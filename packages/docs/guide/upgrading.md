---
title: Upgrading to core 12 and adapter-pgsql 14
---

# Upgrading to core 12 and adapter-pgsql 14

This page is for code written against `@dbsp/core` 11.2 and `@dbsp/adapter-pgsql` 13.2 that moves to the releases
published together: `@dbsp/types` 11.0.0, `@dbsp/nql` 6.0.0, `@dbsp/core` 12.0.0, `@dbsp/adapter-pgsql` 14.0.0,
`@dbsp/cli` 9.0.0 and `@dbsp/mcp-server` 2.0.28. Read it in order:

1. [What gives another answer without an error](#what-gives-another-answer-without-an-error): nothing else will
   warn you about these.
2. [What to check in the database before the upgrade](#what-to-check-in-the-database-before-the-upgrade).
3. [What stops with an error or no longer compiles](#what-stops-with-an-error-or-no-longer-compiles): the compiler, a
   test or the first run tells you.
4. [The order to follow](#the-order-to-follow).
5. [What later releases changed](#what-later-releases-changed), if you install a newer version than those above.

Each change below names the pull request that made it; its description has the full detail.

## What gives another answer without an error

Each of these changes keeps your code compiling and running. A query returns other rows or other values, a write
reaches other rows, or a hook sees another phase. Each example runs against PostgreSQL; the "before" column is what
the published release returns for the same code.

| You are concerned if your code… | Search for | Read |
|---|---|---|
| compares a relation path such as `'department.name'` with `ref()`, `exprRef()`, `outerRef()` or a typed column | a dotted first argument beside `ref(`, `exprRef(`, `outerRef(` | [the right side of a condition](#the-right-side-of-a-condition-is-read-from-the-row-it-is-written-on) |
| reads a count, a sum or another `bigint` or `numeric` output, or a column declared `'integer'` that is `int8` in the database | `count`, `sum`, `avg`, `fn(`, `.asExpr(`, NQL aggregates, `'integer'` columns | [bigint outputs](#counts-and-other-bigint-outputs-are-bigint-values) |
| filters, updates or deletes on an `ancestors` or `descendants` role | the role names in `roles: { ancestors, descendants }` | [recursive roles](#a-condition-on-a-recursive-role-reads-every-level) |
| writes numbers of more than 15 digits in NQL text | long numbers in NQL | [NQL numbers](#a-number-written-in-nql-keeps-its-digits) |
| passes a body built by another `createOrm()` to `existsSubquery()` (`rawExists()`) | `rawExists(`, `rawNotExists(` | [subquery bodies](#an-existssubquery-body-built-by-another-orm-follows-its-own-schema) |
| nests NQL quantifiers over a `bind` | `bind` with nested `some`, `none`, `every` | [NQL bindings](#a-nested-nql-quantifier-over-a-binding-follows-the-table-it-reached) |
| writes an NQL quantifier with an alias, and a name without that alias in its condition | `some(… as …`, `none(… as …`, `every(… as …` | [quantifier aliases](#a-name-in-an-nql-quantifier-with-an-alias-reads-the-row-it-names) |
| filters an include with a typed path in a query that also has a `.join()` with `on` | `orm.tables.` inside `include(` | [include filters](#a-typed-path-in-the-where-of-an-include-reads-the-include-of-its-relation) |
| reads `ctx.phase` in an `onError` hook | `onError(` | [`onError` phases](#onerror-receives-the-stage-that-failed) |
| calls `listAncestors()` or `listDescendants()` on a table with two self-references | `listAncestors(`, `listDescendants(` | [hierarchy shortcuts](#listancestors-and-listdescendants-follow-the-parentid-you-give) |
| reads `pagination.total` of a `paginate()` on a distinct, grouped, joined or inner-include read, or under a `beforeQuery` hook | `paginate(` | [paginate totals](#a-paginate-total-counts-the-rows-the-read-returns) |
| reads its schema from the database, and a foreign key references a unique `id` column that is not the primary key | `getSchemaFromDb(`, `introspect(` | [introspected foreign keys](#an-introspected-foreign-key-joins-the-column-it-references) |
| reads its schema with `getSchemaFromDb()`, or exports it with `dbsp introspect` | `getSchemaFromDb(`, `include(` on such a schema | [introspected names](#an-introspected-schema-is-named-like-its-export) |
| declares a foreign key to another schema with `ref()` under `dbCasing: 'snake_case'` | `ref(` with `schema:` | [foreign keys to another schema](#a-foreign-key-to-another-schema-names-its-target-as-written) |
| migrates a table with a primary key that the schema does not declare, or copies a schema read from the database | tables without `primaryKey`, `ON CONFLICT ON CONSTRAINT` | [undeclared primary keys](#a-primary-key-that-the-schema-does-not-declare-is-removed) |
| uses `every()` on a column that can be NULL | `every(`, NQL `every(` and `all ` | [`every()` and NULL](#every-no-longer-keeps-a-row-whose-related-row-makes-the-condition-null) |
| writes a decimal number inside an NQL expression | `/ 7.0`, `round(`, decimals in NQL `select`, `set`, `where` | [numbers in NQL expressions](#a-number-inside-an-nql-expression-is-a-constant-typed-from-its-digits) |

<!-- One row per change below, in the same order: the most common uses first, then the writes that reach other rows. -->

### The right side of a condition is read from the row it is written on

When the left side of a condition is a relation path, its right side was read from the related row. It is now read
from the row the condition is written on, like beside a plain column
([#2030](https://github.com/oorabona/db-semantic-planner/pull/2030)): `ref()` is the row the condition is written
on, and `outerRef()` is always the query around it. A plain value on the right is not concerned.

| Condition | Read before | Read now | To keep the old meaning |
|---|---|---|---|
| `eq('department.name', ref('name'))`, also with `exprRef()` | the department | the employee | `exists('department', { where: eq('name', ref('name')) })` |
| inside `exists('owner_badges', …)`: `eq('owner.name', outerRef('name'))` | the badge | the employee | `ref('name')` |
| in the `on` of a join: `eq('department.name', outerRef('name'))` | the first table | the joined row | `ref('name')` |
| `inSubquery('department.name', …)` with `outerRef('name')` in the subquery | the department | the employee | `exists('department', { where: inSubquery('name', …) })` |

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, eq, exists, outerRef, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_right;
  CREATE TABLE upgrade_right.departments (id int PRIMARY KEY, name text NOT NULL);
  INSERT INTO upgrade_right.departments VALUES (1, 'Research'), (2, 'Sales');
  CREATE TABLE upgrade_right.employees (
    id int PRIMARY KEY, name text NOT NULL,
    department_id int NOT NULL REFERENCES upgrade_right.departments
  );
  INSERT INTO upgrade_right.employees VALUES (1, 'Sales', 2), (2, 'Bob', 1);
  CREATE TABLE upgrade_right.badges (
    id int PRIMARY KEY, name text NOT NULL,
    owner_id int NOT NULL REFERENCES upgrade_right.employees
  );
  INSERT INTO upgrade_right.badges VALUES (1, 'Bob', 2), (2, 'Gold', 1);
`);
try {
  const orm = createOrm({
    schema: schema({
      departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
      employees: {
        id: { type: 'integer', primaryKey: true },
        name: 'text',
        department_id: ref('departments', { as: 'department' }),
      },
      badges: {
        id: { type: 'integer', primaryKey: true },
        name: 'text',
        owner_id: ref('employees', { as: 'owner' }),
      },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_right');
  const employees = () => orm.select('employees').columns(['name']).orderBy('id');
  const names = async (query: ReturnType<typeof employees>) =>
    (await query.all()).map((row) => row.name);

  // The department named like the employee: only the employee named Sales, in Sales.
  expect(await names(employees().where(eq('department.name', ref('name'))))).toEqual(['Sales']);
  // The old meaning: the department compared with itself.
  expect(
    await names(employees().where(exists('department', { where: eq('name', ref('name')) }))),
  ).toEqual(['Sales', 'Bob']);
  // Inside the exists, outerRef() is the employee and ref() the badge: Bob holds a badge named Bob.
  expect(
    await names(employees().where(exists('owner_badges', { where: eq('owner.name', outerRef('name')) }))),
  ).toEqual(['Sales', 'Bob']);
  expect(
    await names(employees().where(exists('owner_badges', { where: eq('owner.name', ref('name')) }))),
  ).toEqual(['Bob']);
} finally {
  await pool.query('DROP SCHEMA upgrade_right CASCADE');
  await pool.end();
}
```

The full table, with typed columns and the two NQL conditions concerned, is in
[#2030](https://github.com/oorabona/db-semantic-planner/pull/2030).

**Find it:** a condition whose first argument has a dot after a relation name (`'department.name'`) and whose second
argument has `ref(`, `exprRef(`, `outerRef(` or a typed column, directly or inside a subquery or a `caseWhen(`.

### Counts and other `bigint` outputs are `bigint` values

An expression, an aggregate or a column the schema does not declare is read by the type PostgreSQL reports for it
([#1865](https://github.com/oorabona/db-semantic-planner/pull/1865)). A `count(*)` was the string `'3'`; it is now
`3n`. `sum()` over an `integer` column is a `bigint` too. A `numeric` output, such as `avg()`, is its exact text.

A column declared `'integer'` that is `int8` in the database is read the same way: it gave the text `'9'`, and now
gives `9n`. Its row type still says `number`, so the type check does not see it. Declare it
`{ type: 'bigint', js: 'number' }` to read `9`, or `{ type: 'bigint', js: 'string' }` to keep `'9'`.

```typescript
// doctest: skip — excerpt of the complete example below, which runs
const [row] = await orm
  .select('employees')
  .columns([fn('count', star()).as('n'), fn('sum', exprRef('salary')).as('total')])
  .all();
// before: { n: '3', total: '13000' }
// now:    { n: 3n, total: 13000n }
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, eq, exprRef, fn, schema, star } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_counts;
  CREATE TABLE upgrade_counts.employees (
    id int PRIMARY KEY, name text NOT NULL, salary int NOT NULL, badge int8 NOT NULL, code int8 NOT NULL
  );
  INSERT INTO upgrade_counts.employees VALUES (1, 'Ada', 5000, 9, 9), (2, 'Bob', 4000, 8, 8), (3, 'Cid', 4000, 7, 7);
`);
try {
  const orm = createOrm({
    schema: schema({
      employees: {
        id: { type: 'integer', primaryKey: true },
        name: 'text',
        salary: 'integer',
        badge: 'integer',
        code: { type: 'bigint', js: 'number' },
      },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_counts');

  const rows = await orm
    .select('employees')
    .columns([
      fn('count', star()).as('n'),
      fn('sum', exprRef('salary')).as('total'),
      fn('avg', exprRef('salary')).as('mean'),
    ])
    .all();
  expect(rows).toEqual([{ n: 3n, total: 13000n, mean: '4333.3333333333333333' }]);
  expect(await orm.select('employees').count('id', 'n').all()).toEqual([{ n: 3n }]);
  // badge is declared 'integer' and is int8 in the database; code is declared bigint, read as a number.
  expect(await orm.select('employees').columns(['badge', 'code']).where(eq('id', 1)).all()).toEqual([
    { badge: 9n, code: 9 },
  ]);
} finally {
  await pool.query('DROP SCHEMA upgrade_counts CASCADE');
  await pool.end();
}
```

:::

| | `n` | `total` | `mean` |
|---|---|---|---|
| Before | `'3'` | `'13000'` | `'4333.3333333333333333'` |
| Now | `3n` | `13000n` | `'4333.3333333333333333'` |

What the code around it then does:

| Code | Before | Now |
|---|---|---|
| `row.n === '3'` | `true` | `false`, without an error |
| `row.n + 1` | `'31'` | throws `TypeError: Cannot mix BigInt and other types` |
| `JSON.stringify(rows)` | `'[{"n":"3"}]'` | throws `TypeError: Do not know how to serialize a BigInt` |

The pool's own `int8` and `numeric` parsers (`pg.types.setTypeParser`) are no longer called for a compiled query;
`orm.sql()` still uses them. To keep a type, ask for it where the output is named:
`fn('count', star()).as('n', { js: 'number' })` gives `3`, and `{ js: 'string' }` gives `'3'`. A column read
through `*` must be named to carry the option.

**Find it:** every `count`, `sum`, `avg`, `min` and `max`, as a builder method (`.count(`), through `fn(` or in NQL;
`.asExpr(`; columns read through `*` that the schema does not declare; and the code that compares, adds or
serializes what they return. The type check does not see a row that you cast yourself: search for `as unknown as`
near a count. The `int8` columns of a schema, to compare with the ones you declare `'integer'`:

```sql
SELECT table_name, column_name FROM information_schema.columns
WHERE table_schema = 'public' AND data_type = 'bigint'
ORDER BY 1, 2;
```

### The elements of `numeric[]` and `int8[]` are read like their column

The elements of a `numeric[]` and an `int8[]` are read the way dbsp reads a `numeric` and an `int8` column
([#2020](https://github.com/oorabona/db-semantic-planner/pull/2020)). A `numeric[]` gave numbers, rounded
without an error; it now gives the exact text of each element. An `int8[]` gave strings; it now gives `bigint`
values. This holds for a column, an included row, `returning()`, a cursor page, `stream()`, NQL, and a computed
result such as `array_agg()`.

| Stored | Before | Now |
|---|---|---|
| `numeric[]` `{1234567890.12345678901}` | `[1234567890.1234567]` | `['1234567890.12345678901']` |
| `numeric[]` `{NULL,NaN,-0.50}` | `[null, NaN, -0.5]` | `[null, 'NaN', '-0.50']` |
| `int8[]` `{9007199254740993,NULL}` | `['9007199254740993', null]` | `[9007199254740993n, null]` |

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_arrays;
  CREATE TABLE upgrade_arrays.orders (id int PRIMARY KEY, prices numeric[] NOT NULL, ids int8[] NOT NULL);
  INSERT INTO upgrade_arrays.orders
    VALUES (1, '{1234567890.12345678901,NULL,-0.50}', '{9007199254740993,NULL}');
`);
try {
  const orm = createOrm({
    schema: schema({
      orders: {
        id: { type: 'integer', primaryKey: true },
        prices: { type: 'decimal', dbType: 'numeric[]' },
        ids: { type: 'bigint', dbType: 'int8[]' },
      },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_arrays');

  const rows = await orm.select('orders').columns(['prices', 'ids']).all();
  expect(rows).toEqual([
    { prices: ['1234567890.12345678901', null, '-0.50'], ids: [9007199254740993n, null] },
  ]);
} finally {
  await pool.query('DROP SCHEMA upgrade_arrays CASCADE');
  await pool.end();
}
```

:::

To compute with the elements of a `numeric[]`, convert them: `row.prices.map((price) => (price === null ? null :
Number(price)))`, or use a decimal library when every digit counts. `JSON.stringify()` refuses a `bigint`, so a row
holding an `int8[]` throws `TypeError: Do not know how to serialize a BigInt`; send
`row.ids.map((id) => id?.toString() ?? null)`.

A parser registered on the pool for `numeric[]` or `int8[]` (`pg.types.setTypeParser`) is no longer called for a
compiled query; `orm.sql()` still uses it.

**Find it:** columns of type `numeric[]` and `int8[]`, `array_agg()` over such values, the code that compares,
computes with or serializes their elements, and parsers registered for those two types.

### A condition on a recursive role reads every level

A condition on an `ancestors` or `descendants` role tests every row the hierarchy reaches, in reads and in writes,
instead of the first level ([#1861](https://github.com/oorabona/db-semantic-planner/pull/1861)). Ada (1) manages
Bob (2), and Bob manages Carol (3):

```typescript
// doctest: skip — excerpt of the complete example below, which runs
const managesCarol = exists('allReports', { where: eq('name', 'Carol') });
await orm.select('employees').where(managesCarol).all();
// before: Bob        now: Ada, Bob
await orm.update('employees').set({ flagged: true }).where(managesCarol).execute();
// before: flags Bob  now: flags Ada and Bob
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads and writes real rows
import { createOrm, eq, exists, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_levels;
  CREATE TABLE upgrade_levels.employees (
    id int PRIMARY KEY, name text NOT NULL, flagged boolean NOT NULL DEFAULT false,
    "managerId" int REFERENCES upgrade_levels.employees
  );
  INSERT INTO upgrade_levels.employees (id, name, "managerId") VALUES (1, 'Ada', NULL), (2, 'Bob', 1), (3, 'Carol', 2);
`);
try {
  const orm = createOrm({
    schema: schema({
      employees: {
        id: { type: 'integer', primaryKey: true },
        name: 'text',
        flagged: 'boolean',
        managerId: ref('employees', {
          nullable: true,
          roles: { parent: 'manager', children: 'reports', ancestors: 'allManagers', descendants: 'allReports' },
        }),
      },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_levels');
  const managesCarol = exists('allReports', { where: eq('name', 'Carol') });

  const read = await orm.select('employees').where(managesCarol).orderBy('id').all();
  expect(read.map((row) => row.name)).toEqual(['Ada', 'Bob']);

  await orm.update('employees').set({ flagged: true }).where(managesCarol).execute();
  const flagged = await orm.select('employees').where(eq('flagged', true)).orderBy('id').all();
  expect(flagged.map((row) => row.name)).toEqual(['Ada', 'Bob']);
} finally {
  await pool.query('DROP SCHEMA upgrade_levels CASCADE');
  await pool.end();
}
```

:::

| Statement | Before | Now |
|---|---|---|
| `select('employees').where(exists('allReports', { where: eq('name', 'Carol') }))` | Bob | Ada, Bob |
| `update('employees').set({ flagged: true })` with the same condition | updates Bob | updates Ada and Bob |
| `exists('reports', { where: eq('name', 'Carol') })` | Bob | Bob |

The same holds for `notExists`, `some`, `every`, `none`, a dotted column such as `eq('allReports.name', …)` and NQL
conditions. To keep one level, name the direct role: `reports` or `manager`.

**Find it:** the names your schema gives in `roles: { ancestors: …, descendants: … }`, and every condition,
`update()` and `delete()` that uses them.

### A number written in NQL keeps its digits

An NQL number literal that JavaScript cannot hold exactly is no longer rounded
([#1910](https://github.com/oorabona/db-semantic-planner/pull/1910)). `where id = 9007199254740993` looked for
`9007199254740992`, and could read, update or delete the neighbouring row.

```typescript
// doctest: skip — excerpt of the complete example below, which runs
await orm.nql`update employees set badge = 'x' where id = 9007199254740993`.run();
// before: updates the row 9007199254740992
// now:    updates the row 9007199254740993
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads and writes real rows
import { createOrm, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_digits;
  CREATE TABLE upgrade_digits.employees (id bigint PRIMARY KEY, name text NOT NULL, badge text);
  INSERT INTO upgrade_digits.employees VALUES (9007199254740992, 'Ada', NULL), (9007199254740993, 'Bob', NULL);
`);
try {
  const orm = createOrm({
    schema: schema({
      employees: { id: { type: 'bigint', primaryKey: true }, name: 'text', badge: { type: 'text', nullable: true } },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_digits');

  const read = orm.nql`employees | where id = 9007199254740993 | select name`;
  expect(read.dump().params).toEqual(['9007199254740993']);
  expect(await read.all()).toEqual([{ name: 'Bob' }]);

  await orm.nql`update employees set badge = 'x' where id = 9007199254740993`.run();
  expect(await orm.select('employees').columns(['name', 'badge']).orderBy('id').all()).toEqual([
    { name: 'Ada', badge: null },
    { name: 'Bob', badge: 'x' },
  ]);
} finally {
  await pool.query('DROP SCHEMA upgrade_digits CASCADE');
  await pool.end();
}
```

:::

| NQL | Before | Now |
|---|---|---|
| `employees \| where id = 9007199254740993` | parameter `9007199254740992`: Ada | parameter `'9007199254740993'`: Bob |
| `update employees set badge = 'x' where id = 9007199254740993` | updates Ada | updates Bob |
| `select 9007199254740993 as n` | `SELECT 9007199254740992 AS n` | `SELECT 9007199254740993 AS n` |
| `where price = 0.1234567890123456789` | parameter `0.12345678901234568`: another row | parameter `'0.1234567890123456789'` |
| `meta->>9007199254740993` | reads the key `9007199254740992` | reads the key `9007199254740993` |

A whole number up to 9007199254740991, and a decimal that JavaScript prints with the same value, compile as before.
A decimal with more digits than JavaScript keeps was rounded the same way.

**Find it:** numbers of more than 15 significant digits, whole or decimal, written in NQL text, in filters, assignments, `select`
expressions and JSON keys.

### An `existsSubquery()` body built by another ORM follows its own schema

An `existsSubquery()` body (`rawExists()` before) can be built by an ORM whose schema is not the one of the
enclosing query. An `include` inside an `exists()` of that body took its foreign key from the enclosing schema; it now
follows the schema of the body ([#1866](https://github.com/oorabona/db-semantic-planner/pull/1866)). **An `UPDATE` or
`DELETE` of this form can reach other rows.** Here `department` is `home_id` in the enclosing schema and `work_id` in
the body's:

```typescript
// doctest: skip — excerpt of the complete example below, which runs
const worksInSales = work
  .select('jobs')
  .where(eq('id', outerRef('id')))
  .where(exists('employee', { include: { department: { join: 'inner' } }, where: eq('department.name', 'Sales') }));
await home.delete('jobs').where(existsSubquery(worksInSales)).execute();
// before: the department joined by home's foreign key
// now:    the department joined by work's foreign key
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — writes real rows
import { createOrm, eq, exists, existsSubquery, outerRef, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_bodies;
  CREATE TABLE upgrade_bodies.departments (id int PRIMARY KEY, name text NOT NULL);
  INSERT INTO upgrade_bodies.departments VALUES (1, 'Sales'), (2, 'Legal');
  CREATE TABLE upgrade_bodies.employees (id int PRIMARY KEY, name text NOT NULL, home_id int NOT NULL, work_id int NOT NULL);
  INSERT INTO upgrade_bodies.employees VALUES (1, 'Ada', 1, 2), (2, 'Bob', 2, 1);
  CREATE TABLE upgrade_bodies.jobs (id int PRIMARY KEY, employee_id int NOT NULL);
  INSERT INTO upgrade_bodies.jobs VALUES (10, 1), (20, 2);
`);
try {
  const tables = (department: 'home_id' | 'work_id') => ({
    departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
    employees: {
      id: { type: 'integer', primaryKey: true },
      name: 'text',
      home_id: department === 'home_id' ? ref('departments', { as: 'department' }) : 'integer',
      work_id: department === 'work_id' ? ref('departments', { as: 'department' }) : 'integer',
    },
    jobs: { id: { type: 'integer', primaryKey: true }, employee_id: ref('employees', { as: 'employee' }) },
  });
  const home = createOrm({ schema: schema(tables('home_id')), adapter: createPgAdapter(pool) }).withSchema('upgrade_bodies');
  const work = createOrm({ schema: schema(tables('work_id')), adapter: createPgAdapter(pool) }).withSchema('upgrade_bodies');

  const worksInSales = work
    .select('jobs')
    .where(eq('id', outerRef('id')))
    .where(exists('employee', { include: { department: { join: 'inner' } }, where: eq('department.name', 'Sales') }));
  await home.delete('jobs').where(existsSubquery(worksInSales)).execute();

  const left = await pool.query('SELECT id FROM upgrade_bodies.jobs ORDER BY id');
  expect(left.rows).toEqual([{ id: 10 }]);
} finally {
  await pool.query('DROP SCHEMA upgrade_bodies CASCADE');
  await pool.end();
}
```

:::

| Employee of the job | Before | Now |
|---|---|---|
| Ada: lives in Sales, works in Legal (job 10) | deleted | kept |
| Bob: lives in Legal, works in Sales (job 20) | kept | deleted |

**Find it:** `rawExists(` and `rawNotExists(` (now `existsSubquery()` and `notExistsSubquery()`) whose body comes
from another `createOrm()`, above all in `update()` and `delete()`.

### A nested NQL quantifier over a binding follows the table it reached

A relation quantifier nested in another one looks its relation up on the table the enclosing quantifier reached
([#1870](https://github.com/oorabona/db-semantic-planner/pull/1870)). From a binding, the inner level applied the
binding's key again, and joined the reached table on an ordinary column with the same name. When the reached table
also declares a relation with the inner name, a write now reaches other rows. Below, `teams.boss_id` is the relation
`boss` to `employees`; `employees` also has an ordinary column `boss_id`, and its own relation `boss` reads
`coach_id`:

```typescript
// doctest: skip — excerpt of the complete example below, which runs
const program = `teams | select id, boss_id | bind t
delete from logs where id in (t | where some(boss, some(boss, id = 5)) | select id)`;
// before: the inner boss joined employees.boss_id, an ordinary column
// now:    the inner boss follows employees' relation boss (coach_id)
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — writes real rows
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_bindings;
  CREATE TABLE upgrade_bindings.coaches (id int PRIMARY KEY);
  INSERT INTO upgrade_bindings.coaches VALUES (1), (5);
  CREATE TABLE upgrade_bindings.employees (id int PRIMARY KEY, boss_id int, coach_id int REFERENCES upgrade_bindings.coaches);
  INSERT INTO upgrade_bindings.employees VALUES (1, NULL, NULL), (2, 1, 5);
  CREATE TABLE upgrade_bindings.teams (id int PRIMARY KEY, boss_id int REFERENCES upgrade_bindings.employees);
  INSERT INTO upgrade_bindings.teams VALUES (10, 2);
  CREATE TABLE upgrade_bindings.logs (id int PRIMARY KEY);
`);
try {
  const orm = createOrm({
    schema: schema({
      coaches: { id: { type: 'integer', primaryKey: true } },
      employees: {
        id: { type: 'integer', primaryKey: true },
        boss_id: { type: 'integer', nullable: true },
        coach_id: ref('coaches', { as: 'boss', inverse: 'coached', nullable: true }),
      },
      teams: { id: { type: 'integer', primaryKey: true }, boss_id: ref('employees', { as: 'boss', inverse: 'teams' }) },
      logs: { id: { type: 'integer', primaryKey: true } },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_bindings');

  const logsLeftAfterDeleting = async (coach: number) => {
    await pool.query('TRUNCATE upgrade_bindings.logs; INSERT INTO upgrade_bindings.logs VALUES (10), (11)');
    const program = `teams | select id, boss_id | bind t
delete from logs where id in (t | where some(boss, some(boss, id = ${coach})) | select id)`;
    await orm.nql([program] as unknown as TemplateStringsArray).all();
    return (await pool.query('SELECT id FROM upgrade_bindings.logs ORDER BY id')).rows.map((row) => row.id);
  };
  expect(await logsLeftAfterDeleting(5)).toEqual([11]);
  expect(await logsLeftAfterDeleting(1)).toEqual([10, 11]);
} finally {
  await pool.query('DROP SCHEMA upgrade_bindings CASCADE');
  await pool.end();
}
```

:::

Team 10's boss is employee 2, whose coach is 5 and whose ordinary `boss_id` is 1:

| Coach in the program | Before | Now |
|---|---|---|
| 5 | deletes nothing | deletes log 10 |
| 1 | deletes log 10 | deletes nothing |

The same programs written from `teams` instead of the binding already gave the new answer. A nested level whose name
the reached table does not declare is now refused, instead of joining on that column.

**Find it:** NQL programs with `bind` whose binding is the source of a nested `some`, `none` or `every`, above all in
`update` and `delete`.

### A name in an NQL quantifier with an alias reads the row it names

In `some`, `none` or `every` with an alias, a name written without that alias no longer reads the related row
([#1992](https://github.com/oorabona/db-semantic-planner/pull/1992)). A column name reads the table around the
quantifier, and a table name reads the row of that table outside the quantifier. Write the alias to read the related
row:

```typescript
// doctest: skip — excerpt of the complete example below, which runs
orm.nql`departments | where some(staff as s, name = 'x')`;
// before: departments with an employee named 'x'
// now:    the department named 'x', if it has staff; write s.name for the former answer
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_quantifier_alias;
  CREATE TABLE upgrade_quantifier_alias.departments (id int PRIMARY KEY, name text);
  CREATE TABLE upgrade_quantifier_alias.employees (
    id int PRIMARY KEY, name text, department_id int REFERENCES upgrade_quantifier_alias.departments
  );
  INSERT INTO upgrade_quantifier_alias.departments VALUES (1, 'x'), (2, 'y');
  INSERT INTO upgrade_quantifier_alias.employees VALUES (10, 'a', 1), (20, 'x', 2);
`);
try {
  const orm = createOrm({
    schema: schema({
      departments: { id: { type: 'integer', primaryKey: true }, name: { type: 'text' } },
      employees: {
        id: { type: 'integer', primaryKey: true },
        name: { type: 'text' },
        department_id: ref('departments', { as: 'department', inverse: 'staff' }),
      },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_quantifier_alias');

  expect(await orm.nql`departments | where some(staff as s, name = 'x') | select id`.all()).toEqual([{ id: 1 }]);
  expect(await orm.nql`departments | where some(staff as s, s.name = 'x') | select id`.all()).toEqual([{ id: 2 }]);
} finally {
  await pool.query('DROP SCHEMA upgrade_quantifier_alias CASCADE');
  await pool.end();
}
```

:::

`employees` has a `department` (inverse `staff`) and a `manager` (inverse `reports`):

| Condition | Before, the name read | Now, it reads | Former meaning |
|---|---|---|---|
| `departments \| where some(staff as s, name = 'x')` | the employee | the department | `s.name` |
| `employees \| where some(reports as r, manager.name = 'x')` | the manager of the report | the manager of the starting employee | `r.manager.name` |
| `employees \| where some(reports as r, employees.name = 'x')` | the report | the starting employee | `r.name` |
| `employees \| where department_id in (departments \| where some(staff as s, employees.name = 'x') \| select id)` | the employee in the subquery | the employee of the outer query | `s.name` |

Where quantifiers are nested, the nearest one decides. A quantifier without an alias reads as before: a first word is
the related row's column, else one of its relations, else the name of a table around it.

**Find it:** NQL `some(… as …`, `none(… as …` and `every(… as …` whose condition has a name that does not start with
the alias.

### A typed path in the `where` of an include reads the include of its relation

In the `where` of an include, a typed path such as `orm.tables.employees.department.name` reads an include of its
relation before a join written with `on`
([#1866](https://github.com/oorabona/db-semantic-planner/pull/1866)). Below, `department` is also the name of a view on
`departments`, joined by hand as `d`; the relation `employees.department` reads the table `departments`.

```typescript
// doctest: skip — excerpt of the complete example below, which runs
orm
  .select('employees')
  .columns(['name'])
  .join('department', { as: 'd', on: eq('employees.department_id', exprRef('d.id')) })
  .include('boss', { join: 'left', include: [{ relation: 'department', join: 'left' }] })
  .include('buddy', { join: 'left', where: eq(orm.tables.employees.department.name, 'Sales') });
// before: Bob (the employee's department)
// now:    Cid (the boss's department)
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, eq, exprRef, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_paths;
  CREATE TABLE upgrade_paths.departments (id int PRIMARY KEY, name text NOT NULL);
  INSERT INTO upgrade_paths.departments VALUES (1, 'Research'), (2, 'Sales');
  CREATE VIEW upgrade_paths.department AS SELECT id, name FROM upgrade_paths.departments;
  CREATE TABLE upgrade_paths.employees (
    id int PRIMARY KEY, name text NOT NULL,
    department_id int NOT NULL REFERENCES upgrade_paths.departments,
    boss_id int REFERENCES upgrade_paths.employees,
    buddy_id int REFERENCES upgrade_paths.employees
  );
  INSERT INTO upgrade_paths.employees VALUES (1, 'Ada', 1, NULL, NULL), (2, 'Bob', 2, 1, NULL), (3, 'Cid', 1, 2, NULL);
`);
try {
  const self = (parent: string) =>
    ref('employees', {
      nullable: true,
      roles: { parent, children: `${parent}_of`, ancestors: `${parent}_up`, descendants: `${parent}_down` },
    });
  const orm = createOrm({
    schema: schema({
      department: { id: { type: 'integer', primaryKey: true }, name: 'text' },
      departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
      employees: {
        id: { type: 'integer', primaryKey: true },
        name: 'text',
        department_id: ref('departments', { as: 'department' }),
        boss_id: self('boss'),
        buddy_id: self('buddy'),
      },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_paths');

  const names = async (field: Parameters<typeof eq>[0]) =>
    (
      await orm
        .select('employees')
        .columns(['name'])
        .join('department', { as: 'd', on: eq('employees.department_id', exprRef('d.id')) })
        .include('boss', { join: 'left', include: [{ relation: 'department', join: 'left' }] })
        .include('buddy', { join: 'left', where: eq(field, 'Sales') })
        .all()
    ).map((row) => row.name);

  expect(await names(orm.tables.employees.department.name)).toEqual(['Cid']);
  expect(await names('d.name')).toEqual(['Bob']);
} finally {
  await pool.query('DROP SCHEMA upgrade_paths CASCADE');
  await pool.end();
}
```

:::

| Employee | Department | Boss |
|---|---|---|
| Ada | Research | |
| Bob | Sales | Ada |
| Cid | Research | Bob |

| `where` of the include | Filter before | Rows before | Filter now | Rows now |
|---|---|---|---|---|
| `eq(orm.tables.employees.department.name, 'Sales')` | `d.name = $1`: the employee's department | Bob | `department_1.name = $1`: the boss's department | Cid |
| `eq('d.name', 'Sales')` | `d.name = $1` | Bob | `d.name = $1` | Bob |

Before, the path read `d` because its table has the name of the relation. Now it reads the only include of
`employees.department`, the one under `boss`. To filter on the employee's own department, name the join.

**Find it:** typed paths (`orm.tables.…`) in the `where` of an `include()` of a query that also has a `.join()`
written with `on`, or several includes of the same relation. Compare `.dump().sql` before and after the upgrade.

### `onError` receives the stage that failed

`onError` receives the stage that failed, and runs for more failures
([#1872](https://github.com/oorabona/db-semantic-planner/pull/1872)). A hook that tells a database failure by its
phase stops seeing it:

```typescript
// doctest: skip — excerpt of the complete example below, which runs
createHookManager().onError((ctx) => {
  if (ctx.phase === 'afterQuery') alert(ctx.error); // before: a refused read
  if (ctx.phase === 'execute') alert(ctx.error); // now: a refused read or write
  return undefined;
});
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — needs failures from a live PostgreSQL connection
import { createHookManager, createOrm, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_phases;
  CREATE TABLE upgrade_phases.employees (id int PRIMARY KEY, name text NOT NULL);
  INSERT INTO upgrade_phases.employees VALUES (1, 'Ada');
`);
try {
  const seen: { phase: string; code: unknown }[] = [];
  const orm = createOrm({
    schema: schema({
      employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
      missing: { id: { type: 'integer', primaryKey: true } },
    }),
    adapter: createPgAdapter(pool),
    hooks: createHookManager().onError((ctx) => {
      seen.push({ phase: ctx.phase, code: (ctx.error as { code?: unknown }).code });
      return undefined;
    }),
  }).withSchema('upgrade_phases');

  await orm.select('missing').all().catch(() => undefined);
  await orm.select('missing').exists().catch(() => undefined);
  await orm.insert('employees').values({ id: 1, name: 'Ada' }).execute().catch(() => undefined);
  expect(seen).toEqual([
    { phase: 'execute', code: '42P01' },
    { phase: 'execute', code: '42P01' },
    { phase: 'execute', code: '23505' },
  ]);
} finally {
  await pool.query('DROP SCHEMA upgrade_phases CASCADE');
  await pool.end();
}
```

:::

| Failure | Phase before | Phase now |
|---|---|---|
| a read, a set operation, an NQL read or `explain()` the server refuses (`42P01`) | `afterQuery` | `execute`, with `sql` |
| `exists()` the server refuses, or whose answer is not a boolean | hook not called | `execute` |
| a duplicate key (`23505`) or a foreign key refused | `beforeMutation`, without `sql` | `execute`, with `sql` |
| planning or compiling a read | hook not called | `prepare`, without `sql` |
| planning or compiling a mutation | `beforeMutation` | `prepare`, without `sql` |
| adding the included relations to the rows | hook not called | `hydrate` |
| an `afterMutation` hook that throws | `beforeMutation`, without `sql` | `afterMutation`, with `sql` |
| a `beforeQuery`, `beforeMutation` or `afterQuery` hook that throws | its own phase | unchanged |

`HookPhase` has three more members, `prepare`, `execute` and `hydrate`; an exhaustive `switch` over it no longer
compiles until it handles them. `inTransaction` is now also set for `exists()` and mutations; `stream()` keeps its own
rules. [Which stage failed](./observability.md#which-stage-failed) has the whole table.

A hook that looks for `afterQuery` or `beforeMutation` to find a database failure now looks for `execute`.

**Find it:** `onError(` hooks that read `ctx.phase`, and alerting or retry code downstream of them.

### `listAncestors()` and `listDescendants()` follow the `parentId` you give

The two shortcuts followed the first self-reference declared on the table, whatever `parentId` said
([#1891](https://github.com/oorabona/db-semantic-planner/pull/1891)). On a table with two hierarchies, the one you
name is now the one you get:

```typescript
// doctest: skip — excerpt of the complete example below, which runs
await orm.listAncestors('employees', 3, { parentId: 'mentor_id', nodeId: 'id' });
// before: the ancestors through manager_id
// now:    the ancestors through mentor_id
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_hierarchies;
  CREATE TABLE upgrade_hierarchies.employees (
    id int PRIMARY KEY, name text NOT NULL,
    manager_id int REFERENCES upgrade_hierarchies.employees,
    mentor_id int REFERENCES upgrade_hierarchies.employees
  );
  INSERT INTO upgrade_hierarchies.employees VALUES (1, 'Ada', NULL, NULL), (2, 'Bob', 1, NULL), (3, 'Cid', 2, 1);
`);
try {
  const orm = createOrm({
    schema: schema({
      employees: {
        id: { type: 'integer', primaryKey: true },
        name: 'text',
        manager_id: ref('employees', {
          nullable: true,
          roles: { parent: 'manager', children: 'reports', ancestors: 'managers', descendants: 'allReports' },
        }),
        mentor_id: ref('employees', {
          nullable: true,
          roles: { parent: 'mentor', children: 'mentees', ancestors: 'mentors', descendants: 'allMentees' },
        }),
      },
    }),
    adapter: createPgAdapter(pool),
  }).withSchema('upgrade_hierarchies');

  const ancestors = async (parentId: string) =>
    (await orm.listAncestors('employees', 3, { parentId, nodeId: 'id' })).map((row) => row.name);
  expect(await ancestors('mentor_id')).toEqual(['Ada']);
  expect(await ancestors('manager_id')).toEqual(['Bob', 'Ada']);
} finally {
  await pool.query('DROP SCHEMA upgrade_hierarchies CASCADE');
  await pool.end();
}
```

:::

| Ancestors of Cid | Before | Now |
|---|---|---|
| `parentId: 'mentor_id'` | Bob, Ada: the managers | Ada |
| `parentId: 'manager_id'` | Bob, Ada | Bob, Ada |
| `parentId: 'mentorId'` | Bob, Ada | refused; the message lists `'manager_id', 'mentor_id'` |

**Find it:** `listAncestors(` and `listDescendants(` on a table with more than one self-reference.

### A `paginate()` total counts the rows the read returns

`paginate()` now counts the page's own read, after the `beforeQuery` hooks and the default filters, without its
`limit` and `offset` ([#1956](https://github.com/oorabona/db-semantic-planner/pull/1956)). Before, it rebuilt a
count of its own, which counted other rows for a distinct, grouped, joined or inner-include read and for a read a
hook had changed. `total`, `totalPages` and `hasNextPage` change with it.

```typescript
// doctest: skip — excerpt of the complete example below, which runs
await orm.select('staff').columns(['office']).distinct().orderBy('office').paginate({ page: 1, perPage: 2 });
// before: total 5, the rows of the table; all() returns 3
// now:    total 3
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_paginate;
  CREATE TABLE upgrade_paginate.staff (id integer PRIMARY KEY, name text NOT NULL, office integer);
  INSERT INTO upgrade_paginate.staff VALUES (1, 'Ada', 1), (2, 'Bob', 1), (3, 'Cid', 2), (4, 'Dan', NULL), (5, 'Eve', 1);
`);
try {
  const db = schema({
    staff: { id: { type: 'integer', primaryKey: true }, name: 'text', office: { type: 'integer', nullable: true } },
  });
  const orm = createOrm({ schema: db, adapter: createPgAdapter(pool) }).withSchema('upgrade_paginate');
  const offices = orm.select('staff').columns(['office']).distinct().orderBy('office');
  expect(await offices.all()).toHaveLength(3);
  expect((await offices.paginate({ page: 1, perPage: 2 })).pagination).toEqual({
    page: 1,
    perPage: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: true,
    hasPrevPage: false,
  });
  const grouped = orm.select('staff').columns(['office']).groupBy(['office']).orderBy('office');
  expect((await grouped.paginate({ page: 1, perPage: 2 })).pagination.total).toBe(3);
} finally {
  await pool.query('DROP SCHEMA upgrade_paginate CASCADE');
  await pool.end();
}
```

:::

| Read, five rows, offices 1, 1, 2, NULL, 1 | `total` before | `total` now |
|---|---|---|
| `.columns(['office']).distinct()` | 5 | 3 |
| `.columns(['office']).groupBy(['office'])` | PostgreSQL error `42803` | 3 |
| a `beforeQuery` hook keeping four rows, and `.join('office')` that keeps three | 4 | 3 |
| a hook keeping four rows, with `groupBy(['office'])` | PostgreSQL error `42803` | 3 |
| `.forUpdate()` | PostgreSQL error: `FOR UPDATE is not allowed with aggregate functions` | 5; the page is locked, the count is not |

The count runs the hooks again: a `beforeQuery` hook that filters only reads with a `limit` reaches the page and not
the total. A read with an inner include now counts through its join, which costs more than the old count of the
wrong rows: 437 ms against 196 ms on 2,000,000 rows.

**Find it:** `paginate(` on a read with `.distinct()`, `.distinctOn()`, `groupBy(`, `.join(`, an inner include, or
with `beforeQuery` hooks on the ORM.

### An introspected foreign key joins the column it references

In a schema read with `getSchemaFromDb()` or `introspect()`, a foreign key that references a unique column named
`id`, on a table whose primary key is another column, joined the primary key
([#1755](https://github.com/oorabona/db-semantic-planner/pull/1755)). The relation now joins the column the foreign
key references, so an include returns the row the database links:

```typescript
// doctest: skip — excerpt of the complete example below, which runs
const orm = createOrm({ schema: await getSchemaFromDb(adapter), adapter });
await orm.select('orders').include('account').all();
// before: account is the row whose primary key equals orders.account_id
// now:    account is the row whose id equals orders.account_id, as the foreign key says
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, getSchemaFromDb } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_fk_id;
  CREATE TABLE upgrade_fk_id.accounts (pk integer PRIMARY KEY, id integer NOT NULL UNIQUE, name text);
  CREATE TABLE upgrade_fk_id.orders (
    order_id integer PRIMARY KEY, account_id integer REFERENCES upgrade_fk_id.accounts (id)
  );
  INSERT INTO upgrade_fk_id.accounts VALUES (1, 2, 'Ada'), (2, 1, 'Grace');
  INSERT INTO upgrade_fk_id.orders VALUES (10, 1);
`);
try {
  const adapter = createPgAdapter(pool);
  const db = await getSchemaFromDb(adapter, { schema: 'upgrade_fk_id' });
  const orm = createOrm({ schema: db, adapter }).withSchema('upgrade_fk_id');
  expect(await orm.select('orders').include('account').all()).toEqual([
    { order_id: 10, account_id: 1, account: { pk: 2, id: 1, name: 'Grace' } },
  ]);
} finally {
  await pool.query('DROP SCHEMA upgrade_fk_id CASCADE');
  await pool.end();
}
```

:::

| `include('account')` of order 10, `account_id = 1` | Before | Now |
|---|---|---|
| `account` | `{ pk: 1, id: 2, name: 'Ada' }`: the row whose primary key is 1 | `{ pk: 2, id: 1, name: 'Grace' }` |

**Find it:** in the database, a table with a unique `id` column and another primary key, that a foreign key
references.

### An introspected schema is named like its export

`getSchemaFromDb()` now gives tables, columns and relations the names of the file that `dbsp introspect` writes for the
same database ([#2051](https://github.com/oorabona/db-semantic-planner/pull/2051)). With an adapter whose `dbCasing` is
`snake_case`, table and column names become camelCase, in queries, writes and rows. With `preserve`, the default, they
do not change. The names of most `hasMany` relations change under both settings:

```typescript
// doctest: skip — excerpt of the complete example below, which runs
const adapter = createPgAdapter(pool, { dbCasing: 'snake_case' });
const orm = createOrm({ schema: await getSchemaFromDb(adapter), adapter });
await orm.select('users').include('author_posts').all();
// before: include('posts'), and each post as { id: 10, author_id: 1 }
// now:    include('author_posts'), and each post as { id: 10, authorId: 1 }
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads real rows
import { createOrm, getSchemaFromDb } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_from_db;
  CREATE TABLE upgrade_from_db.users (id integer PRIMARY KEY);
  CREATE TABLE upgrade_from_db.posts (id integer PRIMARY KEY, author_id integer REFERENCES upgrade_from_db.users (id));
  INSERT INTO upgrade_from_db.users VALUES (1);
  INSERT INTO upgrade_from_db.posts VALUES (10, 1);
`);
try {
  const adapter = createPgAdapter(pool, { dbCasing: 'snake_case' });
  const db = await getSchemaFromDb(adapter, { schema: 'upgrade_from_db' });
  expect([...db.model.relations.keys()].sort()).toEqual(['posts.author', 'users.author_posts']);
  const orm = createOrm({ schema: db, adapter }).withSchema('upgrade_from_db');
  expect(await orm.select('users').include('author_posts').all()).toEqual([
    { id: 1, author_posts: [{ id: 10, authorId: 1 }] },
  ]);
} finally {
  await pool.query('DROP SCHEMA upgrade_from_db CASCADE');
  await pool.end();
}
```

:::

| Foreign key | Before | Now |
|---|---|---|
| `posts.author_id` to `users`, the column under `snake_case` | `author_id` | `authorId` |
| the same, from `users` | `include('posts')` | `include('author_posts')` |
| `assets.owner_id` to both `teams` and `vendors`, from `teams` | `include('assets')` | `include('owner_assets')` |
| `employees.manager_id` to `employees`, from a manager | `include('employees')` | `include('managers')` |

An include under a former name is refused, and the message names the relations of the table. To list the relations
under their new names, print `[...db.model.relations.keys()]`. To keep the former names for a while, either give the
adapter `dbCasing: 'preserve'` (column and table names only), or pass the model to `createOrm()` directly:
`createOrm({ model: await adapter.introspect({ schema: 'public' }), adapter })`.

`getSchemaFromDb()` also changes in these ways:

- The result has `warnings` when the database holds something the schema cannot express. Nothing is printed.
- Under `snake_case`, two database names that become one name, such as `account_i_d` and `account_id`, are refused.
- `listAncestors()` and `listDescendants()` refuse a column that has several foreign keys to its own table, and name
  the relations to include instead.
- A foreign key on a column that the role of the connection cannot read is left out, with a warning. Before, the
  schema had relations on that column, which it does not have.

A file that `dbsp introspect` writes can differ from the former one in these cases only:

- `information_schema` hides part of a table from the role of the connection: the role holds privileges on some
  columns only, or holds only `SELECT` on the table, which hides its constraints. The file has every column of the
  table and its whole primary key, and it can have more of the foreign keys to the tables that are read and of the CHECK
  constraints: those a schema can declare. `introspect` warns about the columns the role cannot select.
  `getSchemaFromDb()` keeps only the columns `information_schema` shows the role, so its names can differ from the
  file's for such a table. It gives no primary key that the role reads in part: an include that took the part read as
  the key gives a list of every row, where it gave one object for the rows that share that part.
- A table has several foreign keys to itself: each one gets its own `ancestors` and `descendants`, such as
  `manager_ancestors`. The former file did not load.
- A table with a foreign key to itself has a column named `ancestors` or `descendants`: the relation takes another name.
- One column references its own table and another table: the key to its own table now has relations too.
- A UNIQUE constraint over several columns has the name that dbsp computes for the primary key, `pk_<table>`:
  `@dbsp/cli` 9.0.0 leaves it out, with a warning, and later versions that write the name of the key keep it. With the
  former file, `createOrm()` refused every query.

A recursive include through the inverse of a UNIQUE foreign key to its own table, declared in `foreignKeys` with a
name, now walks down to the referencing rows, as an array, with `direction: 'descendants'`. Before, that include took
`direction: 'ancestors'` and returned the referenced rows, one object per level, under the name of the inverse.
`direction: 'ancestors'` on it is now refused; to read the referenced rows, include the relation itself (`as`).

**Find it:** `getSchemaFromDb(` in your code, and a file that `dbsp introspect` wrote.

### A foreign key to another schema names its target as written

Under `dbCasing: 'snake_case'`, a foreign key declared with `ref()` and a `schema` option took the casing for its target
too: `ref('userAccounts', { schema: 'auth', references: ['accountId'] })` referenced `"auth"."user_accounts"
("account_id")`. The target table and its `references` are now database names, used as written
([#1946](https://github.com/oorabona/db-semantic-planner/pull/1946)). The same declaration now references
`"auth"."userAccounts" ("accountId")`. `columns` still names the model's own columns and keeps the casing.

```typescript
// doctest: skip — excerpt of the complete example below, which runs
ref('userAccounts', { schema: 'auth', columns: ['accountId'], references: ['accountId'] });
// before: REFERENCES "auth"."user_accounts" ("account_id")
// now:    REFERENCES "auth"."userAccounts" ("accountId")
ref('user_accounts', { schema: 'auth', columns: ['accountId'], references: ['account_id'] });
// before and now: REFERENCES "auth"."user_accounts" ("account_id")
```

::: details Complete example

```typescript
// doctest: typecheck
import { ref, schema } from '@dbsp/core';
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';

const referencesOf = (target: string, column: string) =>
  generateDDL(
    createPgPhysicalModel({
      mode: 'logical',
      model: schema(
        { loginEvents: { id: { type: 'integer', primaryKey: true }, accountId: 'integer' } },
        {
          loginEvents: {
            foreignKeys: [ref(target, { schema: 'auth', columns: ['accountId'], references: [column] })],
          },
        },
      ).model,
      schema: 'hr',
      dbCasing: 'snake_case',
    }),
  ).filter((statement) => statement.includes('REFERENCES'));

expect(referencesOf('userAccounts', 'accountId')).toEqual([
  'ALTER TABLE "hr"."login_events" ADD CONSTRAINT "fk_login_events_account_id" FOREIGN KEY ("account_id") REFERENCES "auth"."userAccounts" ("accountId");',
]);
expect(referencesOf('user_accounts', 'account_id')).toEqual([
  'ALTER TABLE "hr"."login_events" ADD CONSTRAINT "fk_login_events_account_id" FOREIGN KEY ("account_id") REFERENCES "auth"."user_accounts" ("account_id");',
]);
```

:::

| Declaration, under `dbCasing: 'snake_case'` | Before | Now |
|---|---|---|
| `ref('userAccounts', { schema: 'auth', references: ['accountId'], … })` | `REFERENCES "auth"."user_accounts" ("account_id")` | `REFERENCES "auth"."userAccounts" ("accountId")` |
| `ref('user_accounts', { schema: 'auth', references: ['account_id'], … })` | `REFERENCES "auth"."user_accounts" ("account_id")` | unchanged |

**Find it:** `ref(` with a `schema:` option in a schema used with `dbCasing: 'snake_case'`. Write the database names,
or export the schema again: `dbsp introspect` writes them.

### A primary key that the schema does not declare is removed

A primary key that PostgreSQL named, such as `employees_pkey`, was removed under the name dbsp gives a key,
`pk_employees`, with `IF EXISTS`: the statement did nothing, and the next comparison planned it again
([#1967](https://github.com/oorabona/db-semantic-planner/pull/1967)). The migration now removes the key under its name
in the database. A table created with `generateDDL()` from an introspected schema also keeps that name.

```typescript
// doctest: skip — excerpt of the complete example below, which runs
generateMigrationSQL(await comparePgDatabaseSchema(adapter, physical));
// before: ALTER TABLE "upgrade_pk"."employees" DROP CONSTRAINT IF EXISTS "pk_employees" CASCADE;  (the key stays)
// now:    ALTER TABLE "upgrade_pk"."employees" DROP CONSTRAINT IF EXISTS "employees_pkey";        (the key is removed)
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — reads the catalogue
import { schema } from '@dbsp/core';
import {
  comparePgDatabaseSchema,
  createPgAdapter,
  createPgPhysicalModel,
  generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query('CREATE SCHEMA upgrade_pk; CREATE TABLE upgrade_pk.employees (code integer PRIMARY KEY, name text)');
try {
  const adapter = createPgAdapter(pool);
  const db = schema({
    employees: { code: { type: 'integer', nullable: false }, name: { type: 'text', nullable: true } },
  });
  const physical = createPgPhysicalModel({ mode: 'logical', model: db.model, schema: 'upgrade_pk' });
  const statements = generateMigrationSQL(await comparePgDatabaseSchema(adapter, physical));
  expect(statements).toEqual([
    'ALTER TABLE "upgrade_pk"."employees" DROP CONSTRAINT IF EXISTS "employees_pkey";',
  ]);
  for (const statement of statements) await pool.query(statement);
  const { rows } = await pool.query(
    "SELECT conname FROM pg_constraint WHERE conrelid = 'upgrade_pk.employees'::regclass AND contype = 'p'",
  );
  expect(rows).toEqual([]);
} finally {
  await pool.query('DROP SCHEMA upgrade_pk CASCADE');
  await pool.end();
}
```

:::

| | Before | Now |
|---|---|---|
| Migration of a table whose key the schema does not declare | `DROP CONSTRAINT IF EXISTS "pk_employees" CASCADE`; the key stays | `DROP CONSTRAINT IF EXISTS "employees_pkey"`; the key is removed |
| `generateDDL()` of a schema read from the database | `CONSTRAINT "pk_employees" PRIMARY KEY` | `CONSTRAINT "employees_pkey" PRIMARY KEY`, the name in the source |

**Find it:** in the database, a table with a primary key that the schema does not declare: declare the key if it
must stay. A partition whose parent declares the key needs nothing. In your SQL, `ON CONFLICT ON CONSTRAINT "pk_…"` or
`DROP CONSTRAINT "pk_…"` run against a copy made from an introspected schema: the copy now has the source's name.

<!-- Add a change of this kind as a level-3 heading here, and its row in the table at the top of this part: what changes, a short excerpt, the complete example in a details block, before and after, "Find it". -->

### `every()` no longer keeps a row whose related row makes the condition NULL

[#1968](https://github.com/oorabona/db-semantic-planner/pull/1968)

`every(users.posts, (p) => eq(p.published, true))` kept a user with a post whose `published` is NULL. That post does
not meet the condition, so the user is now left out. The same holds in NQL (`every(…)`, `all posts.published = true`),
nested, on a recursive role, and in the `where` of an update or a delete, which then writes fewer rows.

| `posts` of the user | Before | Now |
|---|---|---|
| `true` and `NULL` | kept | left out |
| `true` | kept | kept |
| none | kept | kept |

Unchanged: a parent without related rows is kept, and `none()` and `notExists()` give the same rows.

To keep the old rows, accept NULL in the condition: `or(eq(p.published, true), isNull(p.published))`, in NQL
`every(posts, published = true or published is null)`.

In the database: a partial index made for the old SQL, such as `WHERE NOT (published = true)`, is no longer used, even
on a `NOT NULL` column. Make it `WHERE NOT (published = true) OR published IS NULL`.

### A number inside an NQL expression is a constant, typed from its digits

[#1981](https://github.com/oorabona/db-semantic-planner/pull/1981)

A number written inside an NQL expression is now part of the SQL text, typed by PostgreSQL from its digits. Before, it
was sent as a parameter, and `7.0` arrived as the integer 7. With `salary integer` = 100, on PostgreSQL 18:

| NQL | Before | Now |
|---|---|---|
| `round(2.5)` | `2` | `'3'` |
| `round(salary / 7.0, 2)` | `'14.00'` | `'14.29'` |

To keep the integer division, write `salary / 7`.

- A number passed as `${value}` or `:name` is still a parameter, which PostgreSQL types from the expression around
  it: `round(salary / ${7.0}, 2)` still gives `'14.00'`.
- Numbers inside expressions are now in the SQL text. Check what your logs keep, and pass a sensitive number as a
  parameter.

## What to check in the database before the upgrade

These changes compare the database with the schema more strictly. Run `dbsp verify` against each database with
`@dbsp/cli` 9.0.0 before you apply a plan.

### A UNIQUE constraint over several columns that the schema does not declare

`comparePgDatabaseSchema` now reports a UNIQUE constraint over several columns that the database has and the schema
does not declare, as a destructive `drop_unique_constraint`
([#1928](https://github.com/oorabona/db-semantic-planner/pull/1928)). `migratePg` refuses it by name, `dbsp plan`
blocks on it. With destructive changes allowed, `dbsp apply` now removes such a constraint from a database that dbsp
manages. Declare the constraint in `uniqueConstraints` to keep it.

**Find it:** in the database, list the constraints and compare them with the `uniqueConstraints` of your schema:

```sql
SELECT conrelid::regclass AS table_name, conname
FROM pg_constraint
WHERE contype = 'u' AND cardinality(conkey) > 1
  AND connamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace);
```

Or let `dbsp introspect` write the declarations, and look for `uniqueConstraints` in the file:

```bash
dbsp introspect --db "$DATABASE_URL" --schema-name public --out current.schema.ts
```

```typescript
// doctest: skip — an excerpt of the file dbsp introspect writes
members: { uniqueConstraints: [{ name: 'members_tenant_email_key', columns: ['tenantId', 'email'] }] }
```

Copy each one into the second argument of `schema()`, under the name of its table.

### Extensions are declared with their schema

An extension is declared with its schema: `{ name: 'vector', schema: 'public' }` instead of `'vector'`
([#1867](https://github.com/oorabona/db-semantic-planner/pull/1867)). Use the schema where it is installed. Every
generated creation writes `WITH SCHEMA`. When an extension is installed in another schema than the one declared, a
comparison with the declaration refuses: `migratePg` throws, `dbsp apply --schema-file` fails, `dbsp plan` is blocked,
and `dbsp verify` exits 1 with an `extension_schema_mismatch` error, or with an error the comparison meets before its
differences, such as an expression of the declaration that cannot be compared. The message names both schemas. The
extension and the tables are left as they were; `migratePg` with `initialize: 'pristine'` can have created dbsp's
ledger before it refuses. An extension that can be relocated moves with `ALTER EXTENSION ... SET SCHEMA`. If it cannot, or stays
where it is, declare its real schema, or remove its declaration: an extension that is not declared is not compared, so
dbsp no longer checks it.

**Find it:** `extensions:` in your schema, against where the database installed each one:

```sql
SELECT extname, extnamespace::regnamespace AS schema_name FROM pg_extension;
```

### An enum whose labels are in another order

PostgreSQL sorts and compares an enum in the order of its labels. The schema comparison reports an enum whose labels
are in another order than the declared one as `enum_value_order`, a change that needs a data migration
([#1996](https://github.com/oorabona/db-semantic-planner/pull/1996)). This includes a database where an earlier
release added a label at the end instead of in its declared place. `generateMigrationSQL()` and `generateDownSQL()`
throw `DataMigrationRequiredError`, `migratePg` and `dbsp apply` refuse it, and `dbsp verify` reports it as a warning.
PostgreSQL has no statement that moves a label: [the schema versioning guide](./schema-versioning#an-enum-whose-labels-are-in-another-order)
shows the data migration that replaces the type.

**Find it:** `dbsp verify` names each enum and both orders. In the database, the order of each enum is:

```sql
SELECT enumtypid::regtype AS enum_name, array_agg(enumlabel ORDER BY enumsortorder) AS labels
FROM pg_enum GROUP BY enumtypid;
```

### A removal no longer cascades

Generated migration SQL used `DROP … CASCADE`, and could remove views, foreign keys and columns that the plan did not
name ([#1868](https://github.com/oorabona/db-semantic-planner/pull/1868)). A removal now removes the object it names
and what PostgreSQL treats as part of it; PostgreSQL refuses the rest with `2BP01` and names the dependent object.
Before you apply a plan that removes a column, a table or a type, remove or change the views and foreign keys that
depend on it.

### Foreign key attributes that the schema does not declare

`comparePgDatabaseSchema` now compares `MATCH FULL`, the column list of `ON DELETE SET NULL (…)` and
`SET DEFAULT (…)`, and `DEFERRABLE INITIALLY IMMEDIATE` with the schema
([#1917](https://github.com/oorabona/db-semantic-planner/pull/1917)). A key that has one of them and a schema that
does not declare it give an `alter_foreign_key`. `generateMigrationSQL` removes the attribute from the database,
`migratePg` refuses the change as `unsupported-change`, and `dbsp verify` warns. Declare the attribute in `ref()`:
`match: 'FULL'`, `onDeleteColumns: [...]` or `deferrable: true`; `dbsp introspect` writes them.

```typescript
// doctest: skip — excerpt of the complete example below, which runs
// in the database: FOREIGN KEY (department_id) REFERENCES departments (id) DEFERRABLE
department_id: ref('departments', { nullable: true }),
// before: no change
// now:    ALTER TABLE "public"."employees" ALTER CONSTRAINT "fk_employees_department_id" NOT DEFERRABLE;
department_id: ref('departments', { nullable: true, deferrable: true }),
// now:    no change
```

::: details Complete example, run against PostgreSQL

```typescript
// doctest: real-db-only — compares a real database
import { ref, schema } from '@dbsp/core';
import {
  comparePgDatabaseSchema,
  createPgAdapter,
  createPgPhysicalModel,
  generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await pool.query(`
  CREATE SCHEMA upgrade_fk_attrs;
  CREATE TABLE upgrade_fk_attrs.departments (id integer CONSTRAINT pk_departments PRIMARY KEY);
  CREATE TABLE upgrade_fk_attrs.employees (
    id integer CONSTRAINT pk_employees PRIMARY KEY,
    department_id integer,
    CONSTRAINT fk_employees_department_id FOREIGN KEY (department_id)
      REFERENCES upgrade_fk_attrs.departments (id) DEFERRABLE
  );
  CREATE INDEX idx_employees_department_id ON upgrade_fk_attrs.employees (department_id);
`);
try {
  const plan = async (deferrable: boolean) => {
    const app = schema({
      departments: { id: { type: 'integer', primaryKey: true } },
      employees: {
        id: { type: 'integer', primaryKey: true },
        department_id: ref('departments', { nullable: true, ...(deferrable ? { deferrable } : {}) }),
      },
    });
    const diff = await comparePgDatabaseSchema(
      createPgAdapter(pool),
      createPgPhysicalModel({ mode: 'logical', model: app.model, schema: 'upgrade_fk_attrs' }),
    );
    return generateMigrationSQL(diff);
  };
  expect(await plan(false)).toEqual([
    'ALTER TABLE "upgrade_fk_attrs"."employees" ALTER CONSTRAINT "fk_employees_department_id" NOT DEFERRABLE;',
  ]);
  expect(await plan(true)).toEqual([]);
} finally {
  await pool.query('DROP SCHEMA upgrade_fk_attrs CASCADE');
  await pool.end();
}
```

:::

With `MATCH FULL` in place of `DEFERRABLE`, the SQL is one `DROP CONSTRAINT …, ADD CONSTRAINT …` that recreates the key
without it, and `includeDestructive: false` leaves it out.

A temporal foreign key (`PERIOD`, PostgreSQL 18) that the schema does not declare is now reported as
`undeclared_temporal_foreign_key`, without SQL. Before, it was read as an ordinary key and its removal was planned.
`dbsp introspect` leaves it out with a warning.

`dbsp verify` reports a changed foreign key as `fk_on_delete_mismatch` only when its `ON DELETE` differs, and as
`fk_definition_mismatch` otherwise; before, every change was `fk_on_delete_mismatch`. A temporal key that the schema
does not declare is the warning `fk_temporal_undeclared`. Scripts that read `dbsp verify --json` and filter on
`fk_on_delete_mismatch` see fewer issues.

**Find it:** in the database, the keys with one of these attributes. This also lists the `NOT ENFORCED` keys, already
reported before; declare them with `notEnforced: true`. `confdelsetcols` exists from PostgreSQL 15.

```sql
SELECT c.conrelid::regclass AS table_name, c.conname AS constraint_name, pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
WHERE c.contype = 'f' AND c.conparentid = 0
  AND (c.confmatchtype = 'f' OR c.confdelsetcols IS NOT NULL
    OR (c.condeferrable AND NOT c.condeferred)
    OR to_jsonb(c) ->> 'conenforced' = 'false')
ORDER BY 1, 2;
```

For temporal keys: `pg_get_constraintdef(oid) LIKE '%PERIOD%'` with `contype = 'f'`.

### A foreign key declared with a name

A name given in `ref(…, { name })` now counts ([#2007](https://github.com/oorabona/db-semantic-planner/pull/2007)).
Before, a key that the database lacked was added as `fk_<table>_<columns>` whatever name was declared, and the
comparison did not read the name of a key that was there. Without `name` in `ref()`, nothing changes. With
`departmentId: ref('departments', { name: 'employees_department' })`:

| The database has | Before | Now |
|---|---|---|
| no such key | added as `fk_employees_departmentId` | added as `employees_department`, exactly as written: `dbCasing` does not map it |
| the key, named `employees_departmentId_fkey` | no change | `foreign_key_name_mismatch`, without SQL: `dbsp verify` fails with `fk_name_mismatch` and gives the statement that renames it; `dbsp plan`, `dbsp apply` and `migratePg` ignore it |
| no such key, and another constraint of the table named `employees_department` | the key added as `fk_employees_departmentId` | `foreign_key_name_taken`, without SQL: `dbsp verify` fails with `fk_name_taken`, `dbsp apply` and `migratePg` refuse and change nothing |
| two keys with its columns and its reference, `k1` and `k2`, that differ (`ON DELETE CASCADE` on `k2`), neither named `employees_department` | `foreign_key_name_mismatch` on `k2`, against `fk_employees_departmentId` | `foreign_key_ambiguous`, without SQL: `dbsp verify` fails with `fk_ambiguous` and gives the statements that rename either one; `dbsp apply` and `migratePg` refuse |

What to do, before the first `dbsp apply`:

1. Search the schema for `ref(` with `name:`. If there is none, stop here.
2. Run `dbsp verify --json` against each database.
3. For each `fk_name_mismatch`, run the statement it gives, once; or remove `name` to accept any name.
4. For `fk_name_taken`, rename or remove the other constraint. For `fk_ambiguous`, rename the right key.

SQL or scripts that name a key added from now on use its declared name, not `fk_<table>_<columns>`. The details are
in [keys and foreign keys](/guide/schema-versioning#keys-and-foreign-keys).

::: details Example, run against PostgreSQL

```typescript
// doctest: real-db-only — compares a real database
import { ref, schema } from '@dbsp/core';
import {
  comparePgDatabaseSchema,
  createPgAdapter,
  createPgPhysicalModel,
  generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const app = schema({
  departments: { id: { type: 'integer', primaryKey: true } },
  employees: {
    id: { type: 'integer', primaryKey: true },
    departmentId: ref('departments', { nullable: true, name: 'employees_department' }),
  },
});
const compare = async (key: string) => {
  await pool.query(`
    DROP SCHEMA IF EXISTS upgrade_fk_name CASCADE;
    CREATE SCHEMA upgrade_fk_name;
    CREATE TABLE upgrade_fk_name.departments (id integer CONSTRAINT pk_departments PRIMARY KEY);
    CREATE TABLE upgrade_fk_name.employees (id integer CONSTRAINT pk_employees PRIMARY KEY, "departmentId" integer);
    CREATE INDEX "idx_employees_departmentId" ON upgrade_fk_name.employees ("departmentId");
    ${key}
  `);
  const diff = await comparePgDatabaseSchema(
    createPgAdapter(pool),
    createPgPhysicalModel({ mode: 'logical', model: app.model, schema: 'upgrade_fk_name' }),
  );
  return { kinds: diff.changes.map((change) => change.kind), sql: generateMigrationSQL(diff) };
};
try {
  expect(await compare('')).toEqual({
    kinds: ['add_foreign_key'],
    sql: [
      'ALTER TABLE "upgrade_fk_name"."employees" ADD CONSTRAINT "employees_department" FOREIGN KEY ("departmentId") REFERENCES "upgrade_fk_name"."departments" ("id");',
    ],
  });
  const renamed = await compare(`ALTER TABLE upgrade_fk_name.employees ADD CONSTRAINT "employees_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES upgrade_fk_name.departments (id);`);
  expect(renamed).toEqual({ kinds: ['foreign_key_name_mismatch'], sql: [] });
} finally {
  await pool.query('DROP SCHEMA IF EXISTS upgrade_fk_name CASCADE');
  await pool.end();
}
```

:::

<!-- Add a check of this kind as a level-3 heading here. -->

## What stops with an error or no longer compiles

<!-- One row per change, in the table of its package. -->

### `@dbsp/core`

| Change | Before | Now | Find it |
|---|---|---|---|
| A relation is named by its declared name ([#1866](https://github.com/oorabona/db-semantic-planner/pull/1866)) | a table name or a camelCase form was accepted | refused; the message lists the relations of the table | relation names in `include(`, `join(`, `exists(` and dotted paths |
| `strictMode`, `withStrictMode`, `disambiguate` and the ambiguous relation errors ([#1866](https://github.com/oorabona/db-semantic-planner/pull/1866)) | options, methods and errors | removed; use `via` or the name of the relation | those names |
| `.join()` on a recursive role ([#1899](https://github.com/oorabona/db-semantic-planner/pull/1899)) | joined the first level only | refused; for the same rows, `join('reports', { as: 'allReports' })`; for the hierarchy, `orm.recursive()` or `include()` | `.join(` with an `ancestors` or `descendants` name |
| A depth in an NQL condition on a recursive role ([#1861](https://github.com/oorabona/db-semantic-planner/pull/1861)) | dropped without a word | refused: `allReports[3].name` becomes `allReports.name` | `[` after a role name in NQL |
| A grouped query with a condition on a recursive role ([#1861](https://github.com/oorabona/db-semantic-planner/pull/1861)) | ran | refused by PostgreSQL unless the group covers the columns the condition reads from the starting row | `groupBy(` beside such a condition |
| `rawExists`, `rawNotExists` ([#1806](https://github.com/oorabona/db-semantic-planner/pull/1806)) | `rawExists(q)` | `existsSubquery(q)`, `notExistsSubquery(q)`; the intent kinds and `WhereRawExistsIntent` are renamed alike | `rawExists`, `rawNotExists`, `WhereRaw` |
| An aggregate of `subquery()` after `.select()` ([#1822](https://github.com/oorabona/db-semantic-planner/pull/1822)) | `.select('id').max('score')` compiled `max(score)` | throws `DBSP_E005`; write `.max('score')` | `subquery(` with `.select(` and an aggregate |
| `cursorPaginate()` with an adapter that does not return the ordering values ([#1848](https://github.com/oorabona/db-semantic-planner/pull/1848)) | read the public column of the last row | throws `InvalidOperationError`; use the adapter released with it, or `paginate()` | `cursorPaginate(` |
| `parentId` of `listAncestors()` and `listDescendants()` ([#1891](https://github.com/oorabona/db-semantic-planner/pull/1891)) | a wrong or missing `parentId` was ignored | throws `InvalidOperationError` listing the accepted columns | `parentId:` |
| `HookPhase` ([#1872](https://github.com/oorabona/db-semantic-planner/pull/1872)) | no `prepare`, `execute`, `hydrate` | an exhaustive `switch` does not compile | `HookPhase`, `ctx.phase` |
| Warning controls ([#1827](https://github.com/oorabona/db-semantic-planner/pull/1827)) | `suppressDxWarnings`, `DBSP_SUPPRESS_DX_WARNINGS`, `WarningCategory` | removed; `emitWarning()` takes only the message | those names |
| `time` columns ([#1918](https://github.com/oorabona/db-semantic-planner/pull/1918)) | typed `Date` | typed `string`, the text read; write the text, `'12:34:56'`: PostgreSQL refuses a `Date` there | columns of type `time`, and `.getHours()` or `new Date()` around them |
| Foreign keys ([#1918](https://github.com/oorabona/db-semantic-planner/pull/1918), [#1810](https://github.com/oorabona/db-semantic-planner/pull/1810)) | typed `number \| string`, also when read through a relation of `schema.tables` | typed as the value the referenced column reads, for example `bigint`, `boolean` or `string` for a `time`; a write still accepts a text or a number | `ref(` to a key that is not an integer; reads through `schema.tables.<table>.<relation>` |
| The column a `ref()` without `references` takes its type from ([#1991](https://github.com/oorabona/db-semantic-planner/pull/1991)) | the primary key of the target table | its `id` column, also when `id` is not the primary key or is itself a `ref()`; to keep another type, `ref('departments', { type: 'uuid' })` | `ref(` to a table whose `id` is not the primary key |
| Column options chosen at run time ([#1810](https://github.com/oorabona/db-semantic-planner/pull/1810)) | typed with one choice | typed with every choice, `null` included: handle the other type, or give the option a literal type | `nullable`, `js`, `type` or `references` with `cond ? … : …` in a schema |
| Row types of `.columns()` ([#1843](https://github.com/oorabona/db-semantic-planner/pull/1843)) | every column of the table, all keys present | one key per entry: a column not selected does not compile; with a list of unknown length or an entry chosen at run time, the keys are optional; a column of another table, and the alias of `.coalesce()` when every field is nullable, can be `null`; no type arguments on `.columns()` and `.coalesce()`; `let q = orm.select(…); q = q.columns([…])` no longer compiles, because the row is another one: put the result in a new variable, or declare `q` as `AnyQueryBuilder` | `Property … does not exist` on a row after `.columns(`, a reassigned `q = q.columns(`, `columns(` with a variable, `.columns<`, `.coalesce<` |
| Column names in a query ([#1944](https://github.com/oorabona/db-semantic-planner/pull/1944)) | any string compiled as a column name | only the names the schema declares compile, so a name in a `string` variable, a name spelled as in the database (`customer_id`) or a misspelled one no longer does; a query whose alias has the name of a column and another type, such as `q.coalesce(['nickname', 'name'], 'nickname')`, is not accepted by a parameter typed `QueryBuilder<T>`: write another alias, or type the parameter `AnyQueryBuilder<T>`; [the calls to rewrite](./column-names.md#calls-to-rewrite) | `is not assignable to type '"id" \| …'`, `This expression is not callable`, `Argument of type 'QueryBuilder<…>'` |
| Columns with a `dbType` that dbsp knows ([#2018](https://github.com/oorabona/db-semantic-planner/pull/2018)) | typed by `type` alone, also when the value read had another type, such as a `bigint` for `{ type: 'integer', dbType: 'int8' }` | typed as the value read: `bigint` for `int8`, `string` for `numeric` and the ranges, `Date` for `timestamptz`, an object for `interval`, `point` and `circle`, an array whose elements can be `null` for `text[]` and the other arrays; a write and a filter still accept what `type` accepted; `InferredRangeValue` is removed; with a parser of your own for the type, write `dbType: 'timestamptz' as string` to keep the type that `type` gives; [the list of names](./schema.md#the-type-that-a-dbtype-gives). `inArray()` on an array column still accepts a list of elements, and PostgreSQL refuses it, as it always did (`could not find array type for data type text[]`): compare the whole array with `eq(books.tags, ['a'])`, which now compiles | `Type 'bigint' is not assignable to type 'number'`, `Type 'Date' is not assignable to type 'string'`, `InferredRangeValue`, `as unknown as` casts on columns with a `dbType`, `inArray(` on an array column |
| Foreign key attributes that PostgreSQL has no key for ([#1917](https://github.com/oorabona/db-semantic-planner/pull/1917)) | accepted | `schema()` and `createPgPhysicalModel()` refuse them, for example `deferred: true` with `deferrable: false`, or `onDeleteColumns` without `onDelete: 'SET NULL'` or `'SET DEFAULT'`; the message says what to write | `deferred:`, `onDeleteColumns:` in `ref(` |
| `paginate()` with an adapter that does not count reads ([#1956](https://github.com/oorabona/db-semantic-planner/pull/1956)) | counted with raw SQL | throws `InvalidOperationError` before the page read; use the adapter released with it, or `paginate({ withCount: false })` | an adapter you implement |
| An `afterQuery` hook that replaces the rows of the `paginate()` count ([#1956](https://github.com/oorabona/db-semantic-planner/pull/1956)) | no check | they must be one row with a whole non-negative `_count`, else `paginate()` throws | `afterQuery` hooks that replace rows |
| A `beforeQuery` hook that turns the `paginate()` count into an exists read ([#1956](https://github.com/oorabona/db-semantic-planner/pull/1956)) | no check | refused | hooks that set `existsWrap` |
| `js: 'number'` on a value it cannot hold exactly ([#1865](https://github.com/oorabona/db-semantic-planner/pull/1865)) | no such option | throws `RangeError` | `js: 'number'` |
| `outerRef()` beside a relation path ([#2030](https://github.com/oorabona/db-semantic-planner/pull/2030)) | read the related row | with no query around it: `outerRef() requires an enclosing query range.`, write `ref()`; `outerRef('profile.id')` where `profile` is only included: `outerRef qualifier 'profile' is not visible in an enclosing query.`, write `exists('posts', { where: eq('id', outerRef('profile.id')) })`; a typed column of a table around the body: `WHERE qualifier '…' is not visible in this query.`, as beside a plain column | `outerRef(` beside a dotted first argument |
| An include that is not recursive, with the `cte` strategy from a relation hint or from `defaultIncludeStrategy` ([#1989](https://github.com/oorabona/db-semantic-planner/pull/1989)) | rows without the relation, a to-many root row repeated per related row; an NQL composed write wrote them as such | throws `InvalidOperationError` at planning, in a builder read, an NQL read, and the final read or source of an NQL composed write, which writes nothing; the message names the hint or the default to change. Remove it: `json_agg` is the default; `join` or `lateral` only for a to-one relation, since a nested `lateral` to-many include repeats the root row, and is refused from `@dbsp/core` 13.0.0 on ([#1987](https://github.com/oorabona/db-semantic-planner/issues/1987)); a recursive include keeps `cte`. `ResolvedIncludeNode.cteRange` is removed | `includeStrategy: 'cte'`, `defaultIncludeStrategy: 'cte'` |

### `@dbsp/nql`

| Change | Before | Now | Find it |
|---|---|---|---|
| `limit`, `offset`, a depth and the offset of `lag` and `lead` ([#1910](https://github.com/oorabona/db-semantic-planner/pull/1910)) | `limit 1.9` read as `limit 1` | refused when not whole or above 9007199254740991; `limit 1.0` still works | those keywords followed by a decimal |
| A function that takes text, given a large number ([#1910](https://github.com/oorabona/db-semantic-planner/pull/1910)) | the text of a rounded number | refused by PostgreSQL; quote it: `lower('9007199254740993')` | large numbers in function arguments |
| A nested quantifier named by a table ([#1870](https://github.com/oorabona/db-semantic-planner/pull/1870)) | `some(teams, some(members, …))` compiled when the query's table declared `members` | refused; write the relation's name, `some(teams, some(roster, …))` | nested `some`, `none`, `every` |
| A name of a relation of the related row, without the alias of its quantifier ([#1992](https://github.com/oorabona/db-semantic-planner/pull/1992)) | `departments \| where some(staff as s, manager.name = 'x')` read the manager of the employee | refused: `condition 'manager.name': 'manager' is not a relation of table 'departments'. Its only relation is 'staff' (employees.department_id).`; write `s.manager.name` | `some(… as …` whose condition names a relation without the alias |
| A column as the value of `@>`, `<@`, `json_contains()` or `json_contained_by()`, read through the alias of a quantifier ([#1992](https://github.com/oorabona/db-semantic-planner/pull/1992)) | `some(staff as s, s.data @> s.data)` bound the column's description as data and matched nothing | refused: `Column 'data' cannot be the value of '@>', which is bound as data. Use a literal or a named parameter.` | those operators and functions with a column on the right, inside `some(… as …` |
| A number where text goes, in an NQL expression ([#1981](https://github.com/oorabona/db-semantic-planner/pull/1981)) | sent as a parameter, typed as text | refused by PostgreSQL: `lower(42)` (42883), `coalesce(name, 0)` (42804), `lag(name, 1, 0) over (…)` (42883); quote the digits, `lower('42')`, `coalesce(name, '0')`. Newly accepted: `1 + 2`, `salary * 1.1`, `salary + 3000000000`, `coalesce(level, 0.5)` | numbers as arguments of text functions, `coalesce(` and `lag(` in NQL |
| A `with` that takes the name of a `bind` ([#2098](https://github.com/oorabona/db-semantic-planner/pull/2098)) | the bound statement left the SQL without a word: a bound write did not run, and a read of that name went to the table of that name | refused: `NQL name 'changed' is used by the bind of statement 1 and by the with clause of statement 2. Rename one of them, and every use of it: '\| bind <other name>' or 'with <other name> as (...)'.`; rename one of them, also in a program that was right (a bound `insert … from` source, a bound query nothing reads) | `with <name> as (` after `\| bind <name>` in the same program |
| `NqlNumberLiteral.value` ([#1910](https://github.com/oorabona/db-semantic-planner/pull/1910)) | `number` | `string`, the text written; `LiteralExpressionIntent.value` can also be `{ exactNumber: '…' }` | code that walks the NQL tree or the intents |

### `@dbsp/adapter-pgsql`

| Change | Before | Now | Find it |
|---|---|---|---|
| Relation names read from the database ([#1755](https://github.com/oorabona/db-semantic-planner/pull/1755)) | `posts` on `users`, for one of `posts.author_id` and `posts.editor_id` | `author_posts` and `editor_posts`; `owner` on `assets` (`owner_id` to `teams` and to `vendors`) becomes `owner_teams` and `owner_vendors`; `tenant` on `orders` (`(tenant_id, buyer_id)` and `(tenant_id, seller_id)` to `members`) becomes `tenant_buyer_members` and `tenant_seller_members`; a former name is refused and the message lists the relations | introspected models with two foreign keys to one table, or one column referencing two tables |
| `compileUpdate()`, `compileDelete()`, `compile()` of a mutation without `where` ([#1841](https://github.com/oorabona/db-semantic-planner/pull/1841)) | wrote the whole table | throws `UnsafeOperationError`; add the `where`, or `allowAll: true` | direct calls to the adapter's compile methods |
| `indexes.drop()` ([#1907](https://github.com/oorabona/db-semantic-planner/pull/1907)) | passed the name into the SQL | refuses an index of another table and a name that designates two indexes; an absent index is an `InvalidOperationError` | `indexes.drop(`, `ddl.dropIndex(` |
| `listIndexes()` and `dropIndex()` of an adapter you implement ([#1907](https://github.com/oorabona/db-semantic-planner/pull/1907)) | `{ name, definition, … }`, `generateDropIndex()` | `{ id, name, definition, … }`, `dropIndex()`; a test that fakes the result of `table.indexes.list()` must add `id` too | your adapter, and mocks of `indexes.list(` |
| EXPLAIN helpers ([#1908](https://github.com/oorabona/db-semantic-planner/pull/1908)) | `buildExplain`, `parseExplainJson` and their kin | removed; call `.explain()` on the read | those names |
| A replaced foreign key ([#1917](https://github.com/oorabona/db-semantic-planner/pull/1917)) | one string, `DROP CONSTRAINT IF EXISTS …;` then `ADD CONSTRAINT …;` | one statement, `ALTER TABLE … DROP CONSTRAINT …, ADD CONSTRAINT …;`, without `IF EXISTS`: if rows break the new key, the old one stays; a change of timing alone is `ALTER CONSTRAINT` | tests or scripts that compare or split this SQL |
| Generated SQL names the schema of `public` types ([#1836](https://github.com/oorabona/db-semantic-planner/pull/1836)) | `"shade"` | `"public"."shade"`; update stored SQL snapshots | snapshots of generated SQL |
| A changed partitioning and a removed enum value ([#1868](https://github.com/oorabona/db-semantic-planner/pull/1868)) | `drop_table` with `isPartitionChange`, `drop_enum` with `isValueRemoval` | `partition_change`, `enum_value_removal`; `generateMigrationSQL()` throws `DataMigrationRequiredError` | those kinds |
| Enum labels in another order than the declared one ([#1996](https://github.com/oorabona/db-semantic-planner/pull/1996)) | a label added at the end, a reorder ignored | a label is added in its declared place; a reorder is `enum_value_order`, and `generateMigrationSQL()` throws `DataMigrationRequiredError` | an exhaustive `switch` over `ChangeKind`; see [an enum whose labels are in another order](#an-enum-whose-labels-are-in-another-order) |
| The name declared in `ref(…, { name })` ([#2007](https://github.com/oorabona/db-semantic-planner/pull/2007)) | no `foreign_key_name_taken`, `foreign_key_ambiguous` | two new `ChangeKind` values, without SQL | an exhaustive `switch` over `ChangeKind`; see [a foreign key declared with a name](#a-foreign-key-declared-with-a-name) |
| Extensions ([#1867](https://github.com/oorabona/db-semantic-planner/pull/1867)) | `'vector'` | `{ name: 'vector', schema: 'public' }`; `ModelIR.extensions` holds these objects | `extensions:` |
| Ledger writes ([#1890](https://github.com/oorabona/db-semantic-planner/pull/1890)) | `appendTransitionAuthorization()` took an executor | it takes the run from `openPgTransitionJournalRun()`; a run ID alone is refused when that run has no event | `appendTransitionAuthorization(`, `writeCompletionJournal(` |
| Observation contexts ([#1808](https://github.com/oorabona/db-semantic-planner/pull/1808)) | an omitted schema meant `public` | the `schema` argument is required | `readPgObservationContextFrom` |
| Pools with `binary: true` ([#1865](https://github.com/oorabona/db-semantic-planner/pull/1865)) | binary results | text results for compiled queries and `orm.sql()` | `binary: true` |
| The bare name of a relation that several includes join, in `orderBy()`, `groupBy()` and `distinctOn()` ([#1895](https://github.com/oorabona/db-semantic-planner/pull/1895)) | `orderBy('author.name')` read the first include | refused: `Qualifier 'author' is joined by several includes. Write the path of one: 'post.author', 'review.author'.` | dotted names in these three calls, in a query with two joined includes whose last relation has the same name |
| A row-level security policy that the database limits to roles, declared without `roles` | SQL was generated for it | `PolicyRolesUndeclaredError`, the change `policy_roles_undeclared`: the message gives the roles to write in `roles`, or `roles: ['public']` for all roles; `includeDestructive: false` leaves the policy as it is | tables with declared policies |

### `@dbsp/cli`

| Change | Before | Now | Find it |
|---|---|---|---|
| `dbsp introspect` when the casing gives two names of the database one name, such as columns `"userName"` and `user_name` ([#1946](https://github.com/oorabona/db-semantic-planner/pull/1946)) | wrote the file | exits 1 before writing and names both; an existing file stays as it was; use `--db-casing preserve`, or rename one of them | scripts that run `dbsp introspect` |
| `dbsp apply` removing a partitioned table whose partition the schema keeps ([#2118](https://github.com/oorabona/db-semantic-planner/pull/2118)) | PostgreSQL removed the partition with its table, rows included: `completed`, exit 0, when the partition was still declared, and `destructive-authority-refused`, exit 59, when dbsp did not manage it, with both tables gone either way | `destructive-authority-refused`, exit 59, before the first statement, and both tables stay; the `detail:` line names the partition and the `ALTER TABLE … DETACH PARTITION …` that keeps it; otherwise remove the partition from the schema too | look in the database for the partitioned table and its partitions, not at the code or the exit code: exit 59 also answers a plan that is not accepted |

## Node.js 24 or later

The next major release of each package declares `"node": ">=24"` in `engines` and build for Node.js 24.
Node.js 22 leaves maintenance on 2027-04-30. The 24 line has no lower bound inside it: no dependency asks for more than
22.12, and the code of the published packages uses nothing newer than Node.js 24.0.0, on which the unit suites run.

On Node.js 22 nothing in the packages stops by itself, but the combination is no longer tested:

| Installing with | On Node.js 22 |
|---|---|
| `npm install` | succeeds, with an `EBADENGINE` warning for each `@dbsp/*` package |
| `pnpm add` | succeeds without a message |
| `npm install --engine-strict`, `engine-strict=true` in `.npmrc`, or pnpm with `engine-strict` | refuses: `EBADENGINE` (npm) or `ERR_PNPM_UNSUPPORTED_ENGINE` (pnpm) |

Move your runtime, your CI and your `engines` field to Node.js 24 or later before you upgrade. On the 26 line, use 26.15.1
or later: earlier releases have a [critical vulnerability in `JSON.parse`](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability).

## The order to follow

Run [Node.js 24 or later](#node-js-24-or-later) first, then:

1. Upgrade every `@dbsp/*` package at once, so that one copy of `@dbsp/types` is loaded.
2. Run the type check. It finds the renamed and removed names, the column names of each query, the row types of
   `.columns()`, `time` columns, columns with a `dbType`, foreign keys and `HookPhase`. With `declaration: true`, run it again after the last correction: TypeScript reports the
   errors of declaration files only once no other error is left.
3. Run your tests, and compare the SQL of the queries that matter with `.dump()` against the published release, above
   all for the cases of [the first part](#what-gives-another-answer-without-an-error).
4. Run `dbsp verify` against each database before you apply a plan, and act on what it reports.
5. With `migratePg()`, run it first with `mode: 'check'`. It throws the refusals an apply throws and writes nothing;
   `would-apply` says there are steps to run. A check skips the definition proofs of the indexes an apply would
   re-record, so an apply can still refuse one ([concurrent reindex](./migrate.md#concurrent-reindex)).

To go back, `@dbsp/adapter-pgsql` 13.2 can check, migrate and adopt on a database that this version has used, with a
model written for 13.2. Finish any interrupted migration or stored plan first. It does not see the attributes of
foreign keys that it cannot declare, such as `MATCH FULL` or `DEFERRABLE`: it reports no drift on them.

## What later releases changed

### The next major release: computed constraint names

dbsp computes a name for the constraint of a `unique: true` column, `<table>_<column>_key`, and for a primary key without a
declared name, `pk_<table>`. The name now counts only when dbsp creates the object
([#2067](https://github.com/oorabona/db-semantic-planner/pull/2067)).

| Change | Before | Now | Find it |
|---|---|---|---|
| A model where an object has the computed name of another one | `createPgPhysicalModel()` threw `PgPhysicalNameCollisionError` | the model is built; `generateDDL()` throws the error, and so does a comparison that creates the table, adds the key or makes the column unique | tests and `catch` blocks around `createPgPhysicalModel(` |
| `PgPhysicalModel` | no `computedNameCollisions` | a required field: a copy made field by field must carry it | objects typed `PgPhysicalModel` |
| `dbsp introspect` and `getSchemaFromDb()`, for a UNIQUE constraint over several columns with the computed name of a column | left out, with a warning | declared; export the schema again, or a comparison with the former file still proposes to drop the constraint | the warning `is left out of the schema: dbsp computes the same name` |
| `.onConflictConstraint('pk_<table>')` when no constraint is declared under that exact name, and another constraint of the table has it once `dbCasing` maps it: `pk_userAccounts` for a table whose key is named `user_accounts_pkey` and whose UNIQUE constraint is named `pk_user_accounts` | used that other constraint | refused: `is absent from the physical model`; write the real name, or the columns | `onConflictConstraint('pk_` |
| The SQL that adds a CHECK constraint, when a constraint of another kind has its name | succeeded without creating the CHECK | PostgreSQL refuses it with `duplicate_object` | stored copies of this SQL, and snapshots: its text changed |
| `dbsp apply <run-id>`, when the stored run creates a CHECK that exists already, and one of the two was planned by an earlier version and the other by this one | the two creations were compared | their records have different formats, so the identity and the definition of the CHECK decide; when they match, the output names the skipped creation, and `--format json` lists it in `result.unverified` with the reason `format-differs`; a run or a record that has [nothing to compare](./cli-usage.md) keeps its own reason | scripts that read `result.unverified` |
| `PG_CREATION_DIGEST_FORMAT` | the format of every result of `pgCreationDigest()` | the format for every object but a CHECK, which has 2; read `format` in the result | `PG_CREATION_DIGEST_FORMAT` |
| `SchemaTranslationAnswers` | `primaryKeyName`, `uniqueConstraintName` | removed; nothing reads them | adapters that implement `schemaTranslation` |

### The next major release: row-level security

Row-level security leaves the model of `@dbsp/core` and `@dbsp/types`: a schema declares it with
[`withRowSecurity()`](./rls-policies.md) of `@dbsp/adapter-pgsql` ([#2122](https://github.com/oorabona/db-semantic-planner/issues/2122)). You are concerned if a model of yours
has `rlsEnabled` or `policies` on a table. dbsp refuses such a model, and never ignores these fields.

| A table had | Write in its entry |
|---|---|
| `rlsEnabled: true` and `policies` | `{ policies }` |
| `policies` only | `{ policies, enabled }`, with the `enabled` of the database |
| `rlsEnabled: true` only | `{ policies }`, with the policies of the database. `policies: []` says that the table has none. |
| `rlsEnabled: false` only | `{ enabled: false, policies }`, with the policies of the database |

`dbsp introspect` writes the entries of a database. Both facts of an entry are now compared, so a declaration that said
only one of them can show a difference in `dbsp verify`.

| Change | Before | Now | Find it |
|---|---|---|---|
| A table with `rlsEnabled` or `policies`, also `false` or `[]` | accepted | refused by queries, table helpers, DDL, comparisons and plans, with the table, the field and the new place; `undefined` is accepted | `rlsEnabled`, `policies` |
| The same names, or `rowSecurity`, in the options of a table of `schema()` | dropped without a word | refused | the second argument of `schema()` |
| The name of a policy under a `dbCasing` | `tenantRows` became `tenant_rows` with `snake_case` | used as written: write the name of the database | policies with a capital letter in their name |
| A policy name with a space or a quote | refused | accepted and quoted | |
| A key that a policy does not have, such as `check`, a value of another type, a `command` in lower case, an empty `using` or `withCheck` | accepted, and left out of the SQL or never equal to the database | refused, with the table, the policy and the key | |
| A schema with row-level security given to the DDL or the comparison of `@dbsp/adapter-sqlite` | refused when `rlsEnabled` was true or `policies` was not empty | refused in every case, and the message says that SQLite has no row-level security | |
| `dbsp introspect` | a warning for each table with row-level security or a policy | the file declares them and imports `@dbsp/adapter-pgsql`, which its project must have; the warning about `FORCE ROW LEVEL SECURITY` stays | scripts that read the warnings |
| `getSchemaFromDb().model` | tables with `rlsEnabled` and `policies` | tables with `rowSecurity`, which their type does not show: read them with `introspect()` of the adapter, which returns `PgTableIR` | |
| A policy read from one schema and refused for another | listed in `boundTo.uses` of the model | `boundTo` is in the policy | `boundTo.uses` with `policy` |
| `introspect({ unsaid: true })` | facts of the kinds `rowSecurity` and `forcedRowSecurity` | one kind, `accessControl`; `inModel` is true for a fact that the model has | `forcedRowSecurity` |
| `PolicyIR` of `@dbsp/types` | the type of a policy | `PgPolicy` of `@dbsp/adapter-pgsql`, with `PgRowSecurity` and `PgTableIR` | `PolicyIR` |
| A policy whose declared SQL is not written as PostgreSQL stores it, compared with a database | a difference, which `migratePg()` and `dbsp apply` refused | no difference when PostgreSQL proves that it is the stored policy: [the cases without an answer](./rls-policies.md#_3-change-the-policies) | |
| `supportsDDLRowLevelSecurity`, and the DDL feature `rowLevelSecurity` | flags of a dialect | removed: only the PostgreSQL adapter has row-level security | custom dialects |
| `generateMigrationSQL()` with `includeDestructive: false`, and the migration SQL of the desktop app | removed a policy, changed it and turned row-level security off | leaves these changes out; the comparison lists them with `destructive: true` | `includeDestructive: false` |
| `hasDestructive` of a comparison and of `dbsp verify --json` | `false` for these changes | `true` | scripts that read it |
| `dbsp apply` for a table with `replace: true` whose row-level security is on in the database and not declared in the schema | replaced the table when it had no policy, and the new one had row-level security off | refused: declare `enabled: false` to replace a table without a policy | `replace: true` |
| The refusal of a change of row-level security by `migratePg()`, `dbsp migrate` and `dbsp apply` | named the change | also says what to execute instead | tests on the message |

### `@dbsp/core` 13.0.0

| Change | Before | Now | Find it |
|---|---|---|---|
| A nested include of a to-many relation with the `lateral` strategy, from `defaultIncludeStrategy` or from the hint of the relation ([#2109](https://github.com/oorabona/db-semantic-planner/pull/2109)) | on PostgreSQL, the root row repeated for each related row, and the relation read as one object, or `null`; on SQLite, refused with `NotYetSupportedError` | throws `InvalidOperationError` at planning on both, and the message names the default or the hint to change; an include has one strategy at every level, so check the default and each hint on the path. With `json_agg`, which PostgreSQL takes when nothing asks for another, the root row comes once and the relation is an array, so a loop over the rows that reads `row.employees.id` becomes a loop over `row.employees`. To-one relations and `\| flat` are not concerned | `'lateral'` in `defaultIncludeStrategy` and in relation hints |

### `@dbsp/nql` 7.0.0

| Change | Before | Now | Find it |
|---|---|---|---|
| A column of `ascendant` or `descendant` in the `select` after a `bind`, where several hierarchies of the table share the word; with `schema()`, all of them do ([#2124](https://github.com/oorabona/db-semantic-planner/pull/2124)) | read the first hierarchy of the schema whose column the binding selects | refused; the message lists the roles to write, for example `manager_descendants.id` in place of `descendant.id`. The key in the row changes with it, unless the column has an alias. A word that means one role still works, and so does a role that has the word for its own name | `ascendant` and `descendant`, also with a depth such as `descendant[1]`, in NQL that reads a `bind` |
| On such a table, a relation to another table that is itself named `ascendant` or `descendant`, read in the `select` after a `bind` by a column or by `*` ([#2124](https://github.com/oorabona/db-semantic-planner/pull/2124)) | could read the other table | refused; give the relation another name in the schema, for example `as: 'team'`, and read `team.*` | relations declared with one of these two names |
| A word without quotes, or in double quotes, as the pattern of `like`, the key of `?` and `json_exists()`, or a key of `json_extract()`, `json_extract_text()`, `json_path()` and `json_path_text()` ([#1844](https://github.com/oorabona/db-semantic-planner/issues/1844)) | read as that text, without an error: `name like nickname` compared with the text `nickname`, not with the column | refused; the message gives the text to write, for example `name like 'nickname'` or `data ? 'email'`. Named parameters and interpolated values still work. A key in braces needs one of them: `json_path(data, "{a,b}")` read the key `{a,b}`, and `json_path(data, '{a,b}')` reads the path `a`, `b`. To compare two columns, write `name = nickname`: the pattern of `like` cannot be a column | `like` and `?` in NQL followed by a word without single quotes, and the keys of these functions |

### The next major release: columns the role cannot read

`migratePg()` compared a table with the columns and the key members `information_schema` shows the role that runs it. It
now compares every column and the whole primary key
([#2161](https://github.com/oorabona/db-semantic-planner/issues/2161)). You are concerned if that role does not have the
privileges of the owner of a declared table, and the schema leaves out a column or the key of that table, or a part of
the key.

| Change | Before | Now | Find it |
|---|---|---|---|
| `migratePg()` adopting a table, when the schema leaves out a column, a key or a key member that `information_schema` does not show the role | `adopt_table`, when the schema matched what the role could see | refused `adoption-refused`, `declared adoption for <table> refuses live shape mismatch`; declare the column and the whole key | `adopt: true`, `initialize: 'adopt-existing'` |
| `migratePg()` on a table it manages, adopted that way or not, with the same omission | `no-drift`, when the schema matched what the role could see | refused `unsupported-change`, `converge refuses change` with `drop_column`, `drop_primary_key` or `add_primary_key`; declare the column and the whole key, and the difference is gone | `migratePg(` |
| `migratePg()` when the schema declares a column or a key that `information_schema` does not show the role | a difference, as if the table lacked it | no difference when the definition matches | |

A managed partition can still leave out the primary key that it inherits from a declared table.

To find what to declare, run `migratePg()` with `mode: 'check'`, as the role that migrates, on a schema that has its
ledger. The `changes` of the refusal name the columns and the keys. A refused adoption names those of one table: correct it
and run the check again until no refusal is left. Without `SELECT` on the whole table, write a default that is an
expression as the refusal shows it (`abs(1)`, not `ABS(1)`).

### `@dbsp/adapter-pgsql` 15.0.0

| Change | Before | Now | Find it |
|---|---|---|---|
| A column of a to-many relation or of a hierarchy selected after a `bind` in NQL, which is a list ([#2145](https://github.com/oorabona/db-semantic-planner/pull/2145)) | the values of the JSON that PostgreSQL sends: `9007199254740992` for the `bigint` 9007199254740993, `0.1` for the `decimal` 0.10, a string for a date or a `bytea`, the string `'NaN'` | the values that a direct select of the column returns: `9007199254740993n`, `'0.10'`, a `Date`, a `Buffer`, `NaN` | NQL programs with `bind` and a selected `relation.column`; `JSON.stringify()` of their rows, which refuses a `bigint`; the type given to `orm.nql<T>`, which the compiler cannot check |
| The same list of a `bigint` column declared `js: 'number'`, when a value does not fit in a number | rounded, without an error | refused, as a direct select of the column does | columns declared `js: 'number'` in such a list |

[Lists after a `bind`](./includes.md#lists-after-a-bind) says which lists keep their JSON values.

### `@dbsp/adapter-pgsql` 14.2.2

| Change | Before | Now | Find it |
|---|---|---|---|
| A model read from one schema and created in another, with a row-level security policy that calls a function or reads another table of the first schema, also one shared on purpose | the policy was created with its link to the first schema | refused with `PgSchemaBindingError`, as for a CHECK constraint; the message names the policy and the object, and [the guide](./schema.md#names-in-an-introspected-schema) says what to do | `introspect()` or `getSchemaFromDb()`, then another `schema` |
| The same, when the first schema is in the `search_path` of the connection that reads the model | the policy could be created with the name of that object without its schema, which the `search_path` of the creation then decided | refused in the same way | `search_path` in the role, the database or the connection string |
| The same, with a policy that queries its own table | the policy was created with the table of the first schema | refused in the same way | a policy with a subquery on its own table |
| The same, with a policy that compares an enum column, or a `varchar` column whose collation is in the first schema | PostgreSQL refused the enum comparison; the other policy was created | refused in the same way | enum columns, and columns with a `COLLATE` of their own schema |
| The type `SchemaUse` | four kinds of item | a fifth one, `{ policy }` | code that reads `boundTo.uses` |

### `@dbsp/adapter-pgsql` 14.1.1

| Change | Before | Now | Find it |
|---|---|---|---|
| A `date`, `timestamp` or `timestamptz` in a binding that a later statement of an NQL program reads, when PostgreSQL returned it in another form than ISO, the default `DateStyle`; NULL and `infinity` are accepted ([#2213](https://github.com/oorabona/db-semantic-planner/pull/2213)) | stored or compared as NULL, without an error | refused, and the program is rolled back; run `SET datestyle = 'ISO'`, or leave the column out of the binding | `datestyle` in the role, the database or the connection string |
| The rows of a binding in the parameters that hooks receive ([#2213](https://github.com/oorabona/db-semantic-planner/pull/2213)) | one parameter for each value | one JSON text for each binding that has rows; `redactParams()` hides it as a whole when one cell matches | hooks that read `parameters` by position |

### `@dbsp/cli` 9.1.1

"Before" is what the versions up to 9.1.0 do.

| Change | Before | Now | Find it |
|---|---|---|---|
| An NQL program that writes and then reads, in `dbsp repl` ([#2174](https://github.com/oorabona/db-semantic-planner/issues/2174)) | one `WITH`, and the read showed the rows from before the write | the statements run one after the other, and the read shows what the program wrote; `sql` and `params` are those of the last statement, and `sequence` in the JSON report has them all | assertion files with `sql.equals`, `sql.matches` or `params` on such a program |
| The same program with `.explain on`, when it ends with a read | the plan of the one `WITH` | refused; the message says how to get the plan of one statement | `.explain on` in `--input` files |
| The same program, when a later statement reads a bind that has an `aclitem[]`, an array that contains NULL under `array_nulls = off`, a date in a `DateStyle` other than ISO, or more than about 536 million UTF-16 code units | ran | refused, and the program is rolled back | programs with such a column in a bind |
| The same program, when a later statement reads a bind that is read before the write with an array column, `order by` and a row lock such as `for update` together, also with the default settings | ran | refused with `cannot preserve the result order of a row-locking producer`, and rolled back; bind only the key and read the array from the table afterwards, as in [this example](./cli-usage.md#an-array-in-an-ordered-and-locked-bind) | programs with `for update` and `order by` in a bind |

## The next major release

### A query with the name of a table is refused

| Change | Before | Now | Find it |
|---|---|---|---|
| A `bind` or a `with` in NQL, `orm.withCte()` or `orm.recursive()` that has the name of a table of the schema ([#2012](https://github.com/oorabona/db-semantic-planner/issues/2012), [#1013](https://github.com/oorabona/db-semantic-planner/issues/1013)) | the named query hid the table: a relation that reaches the table, or a later read or write, could use the rows of the query without an error | refused: `A query cannot be named 'employees': it is the name of table 'employees' of the schema. Give the query another name.` | the names after `bind`, `with`, `withCte(` and `recursive(` that are also tables of `schema()` |

Give the query another name and use that name where you want its rows. If the query had the name of the table on purpose,
to keep only some rows of a related table, write the condition in the relation:

```text
-- Before
employees | where active = true | bind employees
departments | where some(staff, salary > 100) | select id

-- Now
departments | where some(staff, active = true and salary > 100) | select id
```

The name that the table has in the database is refused too. Under `dbCasing: 'snake_case'`, a table `staffMembers` refuses
both `staffMembers` and `staff_members`, and the message for the second names the table: `A query cannot be named
'staff_members': it is the name of table 'staffMembers' in the database. Give the query another name.` Under `preserve`,
`staff_members` stays free.

On a typed ORM, `orm.select()` accepts only the tables of the schema. Where the step of a `recursive()` read the CTE by
the name of a table, write its new name with a cast, `orm.select('chain' as never)`, or join it by name.

A relation that starts from a named query still works: `employees | where active = true | bind active_staff`, then
`active_staff | select id, department.name`.

### A migration that removes a column and what depends on it

PostgreSQL removes a key, an index or a CHECK constraint with a column that it needs. The SQL of a migration now says what
happens to them ([#2190](https://github.com/oorabona/db-semantic-planner/issues/2190),
[#2191](https://github.com/oorabona/db-semantic-planner/issues/2191),
[#1883](https://github.com/oorabona/db-semantic-planner/issues/1883)). Your code does not change. Look for stored copies and
snapshots of this SQL.

| Change | Before | Now | Find it |
|---|---|---|---|
| `generateMigrationSQL()`, when the `INCLUDE` of a key that the schema keeps has the removed column | the column and the key were gone, and the table accepted duplicates until the next migration | the key is [added again without the column](./schema-versioning.md#a-removed-column-in-the-include-of-a-key) | `drop_column` for a column that an `INCLUDE` of the database has |
| `generateDownSQL()`, for a key, a foreign key, an index or a CHECK constraint that needs a removed column or table | the statement that creates it, which PostgreSQL refused | a `-- WARNING: Cannot reverse …` line; [the guide](./schema-versioning.md#undoing-a-migration) has the cases where DOWN still stops | DOWN scripts that stop with the error `42703` or `42P01` |

To find the keys of a database that a past migration removed this way, run `dbsp verify`: a missing primary key gives
`primary_key_mismatch`, and a missing UNIQUE constraint `unique_mismatch` or `missing_unique_constraint`.

### An adapter declares less

You are concerned if you wrote an adapter for a database, if you build the capabilities of a dialect yourself, or if your
application reads `adapter.capabilities` or `adapter.dialectCapabilities` of our adapters, also in JavaScript. The adapter now decides when it compiles a statement, and dbsp no longer decides from a flag. dbsp read none of the
fields in the first five rows; the other rows replace fields and an option that had an effect. `createOrm()` also
accepts an adapter without `dialectCapabilities`. The fields are gone from `@dbsp/types` and `@dbsp/core` ([#2236](https://github.com/oorabona/db-semantic-planner/issues/2236)).

| Delete | In | What decides |
|---|---|---|
| `supportsReturning`, `supportsSchemas`, `supportsWindowFunctions`, `supportsArrayType`, `supportsRecursiveCTE` | `capabilities` of the adapter (`AdapterCapabilities`) | the compile methods of the adapter, and its `withSchema()` |
| `supportsReturning`, `supportsSchemas`, `supportsWindowFunctions`, `supportsJsonType`, `supportsTransactionTimeout` | `dialectCapabilities` of the adapter (`DialectCapabilities`) | the same |
| `recursivePathStyle`, `stringConcatStyle`, `identifierQuote`, `parameterStyle`, `limitStyle`, `booleanStyle` | `dialectCapabilities` of the adapter | the SQL that the adapter writes |
| imports of `FeatureTranslator`, `TranslationContext`, `DDLFeatureElementMap`, `DDLFeatureVersionRange` | `@dbsp/types` | nothing used them |
| imports of `MYSQL_CAPABILITIES`, `DUCKDB_CAPABILITIES`, `MSSQL_CAPABILITIES` | `@dbsp/core/internal` | write the object in your adapter |
| `supportsArrayType`, `supportsRangeTypes`, `supportsJsonOperators`, `supportsRowLevelLocks`, `supportsLockWaitPolicies` | `dialectCapabilities` of the adapter | the compile methods of the adapter |
| `supportsSetOperationTail`, `supportsInsertMatchInput`, `supportsBatchDuplicateMatchCheck`, `nqlRefusal` | `capabilities` of the adapter | `answers` of the compiled statement (below); for `nqlRefusal`, the compile methods |
| `supportsRecursiveCTE`, `supportsLateralJoin`, `supportsJsonAgg` | `dialectCapabilities` of the adapter | `resolveIncludeStrategy()` of the adapter (below) |
| the option `dialectCapabilities` | every compile method, such as `adapter.compile(plan, options)` | the adapter |
| the option `dialectCapabilities` | `createOrm({ planOptions })`, `withPlanOptions()` and `plan()` | `defaultIncludeStrategy`, or the adapter given to `plan()` (below) |
| the option `dialectCapabilities` | `compareSchemata()`, `comparePgDatabaseSchema()`, `generateMigrationSQL()` and `generateDownSQL()` of `@dbsp/adapter-pgsql` | nothing: every change is compared and written (below) |
| the option `dialectCapabilities` | `canonicalizeCheckConstraints()` of `@dbsp/adapter-pgsql` | its option `canonicalizeCheckConstraints: false` skips the work |
| the option `dialectCapabilities` | `generateDDL()` of `@dbsp/adapter-pgsql`, the function and the method of the adapter | nothing: every part of the schema that dbsp can generate is written (below) |
| the capability argument, with `caps` and `targetVersion` | `generateCreateIndex()`, `renderCreateIndex()`, `assertCreateIndexSupported()` and `assertCreateIndexesSupported()` of `@dbsp/adapter-pgsql` | nothing (below) |
| imports of `IndexCapabilityContext` and `IndexFeatureUnsupportedError` | `@dbsp/adapter-pgsql` | nothing throws or takes them |
| `derivePgCapabilitiesForVersion()` | `@dbsp/adapter-pgsql` | `assertPostgresqlTargetVersion()` (below) |

An application that reads one of these fields gets `undefined` now, so a test such as
`if (adapter.capabilities.supportsReturning)` takes the other branch without an error. Search your code for the names. Decide
from the adapter that you use: the PostgreSQL and the SQLite adapter both return the columns of a write with `.returning(['id'])`.

Search for the names in an adapter too. TypeScript reports a leftover field only in an object literal written where the type
is expected, and only the first one; it accepts a profile that comes from a variable or from a copy. An adapter in
JavaScript keeps working: dbsp ignores the fields. If your adapter cannot do one of these operations, refuse it when it
compiles the statement.

The option `dialectCapabilities` is refused with an `InvalidOperationError`: an ignored option would give you other SQL than
you asked for. Delete it. Nothing replaces `supportsArrayType: false`, which made the
PostgreSQL adapter write `IN ($1, $2)` in place of `= ANY ($1)`.

In the DDL, in the comparison of a schema and in its migration, remove the option: every change is compared, and every part of the schema that dbsp can generate is written. `generateDDL()`, `generateMigrationSQL()` and `generateDownSQL()` return a list of statements; to leave
something out, read the list and keep the statements that you want to run. dbsp does not check what is left.

The functions that write or check one index refuse the argument with the capabilities. In `generateCreateIndex()`, `ifNotExists`
stays the fifth argument: pass `undefined` before it.

`derivePgCapabilitiesForVersion(version)` is now `assertPostgresqlTargetVersion(version)`. It refuses the same texts and the same
versions, with the same messages, and returns nothing: each version that dbsp supports gets the same SQL.

**If you wrote an adapter, a compiled statement says what it does.** Three demands change the rows or the safety of a
statement, and an older adapter may not know them: `returning(columns, { matchInput: true })`, `batchSet(…, {
duplicateMatchCheck: true })`, and `orderBy`, `limit` or `offset` on a set operation. When your SQL does what was asked,
add the name to `answers` of the compiled query:

```typescript
// doctest: skip — a fragment of an adapter
return compiledQueryFromProjection({
  sql, parameters, columnMetadata,
  answers: ['setOperationTail'], // or 'matchInput', or 'duplicateMatchCheck'
});
```

`setOperationTail` covers the whole set operation: its own `orderBy`, `limit` and `offset`, and those of its operands, a
`SELECT` with a `limit` included. It is asked for in NQL too. Without
the answer, dbsp throws an `InvalidOperationError` after your adapter compiled the statement and before it runs; `dump()`
throws too. It used to throw at `.limit()` or `.orderBy()`.

`first()` of the builder asks a set operation for one row, so it needs the answer `setOperationTail` too, also when the query
has no `limit`. With an `afterQuery` hook or observer, `first()` adds no limit, because the hook sees every row; a limit, an
offset or an order that you wrote still needs the answer. In NQL, `first()` takes the first row of the statement and asks for
no limit. On an adapter that did not declare `supportsSetOperationTail`, `first()` read every row and kept the first one; it
now throws. Give the answer, or read with `all()`. The PostgreSQL and the SQLite adapter give it.

**If you chose how to read includes with the option, name the strategy:**

```typescript
// doctest: skip — two versions of the same call
// Before
orm.select('posts').withPlanOptions({
  dialectCapabilities: { ...adapter.dialectCapabilities, supportsJsonAgg: false },
}).include('author');

// Now
orm.select('posts').withPlanOptions({ defaultIncludeStrategy: 'join' }).include('author');
```

A `join` written on the include and the hint of the relation still come first.

**If you call `plan()` yourself, give it the adapter that compiles the plan:** `plan(query, model, { adapter })` in place of
`plan(query, model, { dialectCapabilities: adapter.dialectCapabilities })`. Without an adapter, a recursive include is
refused. Where you chose no strategy, a nested to-one include is planned as a join, and a nested to-many include and a flat
one with a limit are refused.

**If you wrote an adapter, it needs `resolveIncludeStrategy()`.** dbsp asks it how to read an include, also in an NQL program
with a `bind`, and no longer asks a flag in its place. It does not ask for a relation read from a bound name
(`posts | bind p`, then `p | select id, author.*`): that one is always `json_agg`, unless your adapter has
`preflightNqlProgramStep()`. The type `Adapter` requires `resolveIncludeStrategy()`. `createOrm()` accepts
an adapter without it, and then plans as `plan()` without an adapter: an adapter with `supportsJsonAgg: true` and no method
read a to-one include with a JSON aggregate, and now reads it with a join. A nested to-many include is refused where the
application chose no strategy, and a recursive one in all cases. With the method, a recursive include always has the
strategy `cte`, and dbsp does not ask: refuse it when you compile, if you cannot write it.

`transactionTimeoutMs` still checks the version of the server.

### The warning of a locking read has another text

A read with a lock, such as `.forUpdate()`, prints a warning when dbsp plans it outside `orm.transaction()`. It is printed
by `plan()`, `dump()`, `explain()`, `all()`, `first()` and a stream. When the ORM has query hooks, only `plan()` and
`dump()` print it, and an NQL read never does: this did not change. The warning now says: `[dbsp] This read takes a lock. The lock of this read ends with the read, or when its stream closes.`

- On SQLite, it is printed too. It was not before.
- It is no longer printed on an adapter that is itself in a transaction, such as one that you gave a client after `BEGIN`.

If you filter your logs by the old text, `Row-level lock (FOR UPDATE/SHARE) used outside a transaction`, search for it.

### `exportCsv` and `importCsv` are reserved relation names

`orm.tables.<name>` now has the helpers `exportCsv()` and `importCsv()` (see [table transfer](./ddl-helpers.md#table-transfer-csv)), like `truncate`, `vacuum`, `storageSize`, `alterColumn` and `indexes`. So `schema()` refuses `exportCsv` and `importCsv` as the declared name of a relation.

| You are concerned if your schema… | What you see | What to write |
|---|---|---|
| names a relation `exportCsv` or `importCsv` with `as`, with `inverse`, as a role of a table that refers to itself, or as the key of a many-to-many relation | `schema()` throws a `SchemaValidationError` whose message starts `Duplicate or invalid relation name <table>.exportCsv: the declared name is reserved.` | another name. Change it in every call that names the relation: `include()`, `join()`, `exists()` and dotted paths. |
| has a foreign key `exportCsvId` or `importCsvId` without `as`, so that the relation takes its name from the column | nothing at `schema()`. Queries keep working. On `orm.tables.<name>`, `exportCsv` is now the helper, not the relation. | the same name if you only use it in queries. To reach the relation as a reference, use `schema.tables.<name>` (below). Or give the foreign key an `as` with another name. |
| has a column named `exportCsv` or `importCsv` | nothing at `schema()`. Queries keep working. On `orm.tables.<name>`, `exportCsv` is now the helper, not the column. | the same name if you only use it in queries. To reach the column as a reference, use `schema.tables.<name>` (below). |

Search your code for `exportCsv` and `importCsv`.

### A column or a relation that a helper hides

A helper name hides a column or a derived relation of the same name on `orm.tables.<name>` only. This was already so for `truncate`, `vacuum`, `storageSize`, `alterColumn` and `indexes`. `schema.tables.<name>` still gives the reference to it, where `schema` is the value that `schema()` returned:

```typescript
// doctest: skip — illustrates a table that has a column named like a helper
import { eq, schema } from '@dbsp/core';

const db = schema({
  reports: { id: 'integer', exportCsv: { type: 'boolean', nullable: true } },
});

// `orm.tables.reports.exportCsv` is the helper. The column is here:
const flagged = eq(db.tables.reports.exportCsv, true);
```

### The reports of `dbsp repl` show the text of PostgreSQL

In the reports of `dbsp repl`, a value for which JSON has no form of its own is now the text of PostgreSQL
([#2041](https://github.com/oorabona/db-semantic-planner/issues/2041)). Before, a date was the day before for a reader east of
Greenwich, and `db.value.equals` with `"value": null` passed for an infinite date and for `NaN`. Numbers, booleans, texts,
JSON documents, `NULL`, and the rows of an include do not change.

| Value, in `.output json`, `--format json`, `db.value.equals` and `db.output` | Before | Now |
|---|---|---|
| a `date` | `"2026-01-01T23:00:00.000Z"` in Paris | `"2026-01-02"` |
| a `timestamp` | `"2026-01-02T02:04:05.123Z"` in Paris | `"2026-01-02 03:04:05.123456"` |
| a `timestamptz` | `"2026-01-02T03:04:05.123Z"` | `"2026-01-02 03:04:05.123456+00"`, in the time zone of the session |
| an infinite date, `NaN`, an infinite number | `null` | `"infinity"`, `"NaN"`, `"Infinity"` |
| a `bytea` | `{"type":"Buffer","data":[0,255]}` | `"\\x00ff"` |
| an `interval`, a `point`, a `circle` | `{"days":1,"hours":2}`, `{"x":1.5,"y":2}`, `{"x":1,"y":2,"radius":3}` | `"1 day 02:00:00"`, `"(1.5,2)"`, `"<(1,2),3>"` |
| an array of dates, of `bytea`, of intervals or of points | an array of these forms | an array of these texts |

| Also changed | Before | Now |
|---|---|---|
| An `interval`, a `point` or a `circle` in a table or a CSV report | a column for each part, such as `leave_days` and `leave_hours` | one column, `leave`, with the text |
| An array of dates, of `bytea`, of intervals or of points, or an array with `NaN`, in a table or a CSV report | `{2026-01-02}` | `["2026-01-02"]`, like the other arrays |
| A number inside a JSON value that is too large for JavaScript, such as `1e400`, in `db.value.equals` and `--format json` | `null` | its digits, as a text |
| `results[].rows` of `executeBatch()` of `@dbsp/cli/batch` | `Date`, `Buffer` and objects | the same texts as in JSON |

Correct the expected values of your assertion files: `grep -rnE "T[0-9:.]+Z|Buffer" --include='*.assert.dbsp' .` finds most of
them. An assertion on a `timestamptz` now needs a fixed time zone: add `?options=-c%20TimeZone%3DUTC` to the connection URL.

### `.dump` and `.load` of `dbsp repl`

Both commands now use [`exportCsv()` and `importCsv()`](./ddl-helpers.md#table-transfer-csv), and a dump comes back as the
same rows ([#2047](https://github.com/oorabona/db-semantic-planner/issues/2047),
[#2048](https://github.com/oorabona/db-semantic-planner/issues/2048),
[#2049](https://github.com/oorabona/db-semantic-planner/issues/2049)). Files that `.dump` wrote before are not read the same
way: dump the table again. [The guide of the two commands](./cli-usage.md#dump-and-load-a-table-to-a-file-and-back) has the
options.

| Change | Before | Now | Find it |
|---|---|---|---|
| An empty cell in a file for `.load` | an empty text | `NULL`, and `""` is an empty text; `--null-text \N` keeps the former reading | `.load` of files with empty cells |
| A file with `;`, tabs, apostrophes around the texts, or without names | the format was guessed | give `--delimiter`, `--quote` or `--no-header` | `.load` of files of other tools |
| A column of the file that the table does not declare | left out without a message | refused, and so is a file without a byte, unless `--no-header` is given; correct the file | `.load` of files with more columns |
| `.load` into a table that the schema file does not declare | accepted | refused: `Table not found`; declare the table | `.load` in `--input` files |
| `.load` into a plain view, with a value for a generated column, or into a table whose row-level security applies to the role | an `INSERT` | refused by PostgreSQL | the same |
| A `.load` that PostgreSQL refuses | the batches of 100 rows before the error stayed | no row stays. When the message says that PostgreSQL did not confirm, look at the table before you load again | scripts that load the rest of a file after an error |
| Both commands without `.use` or `--use` | the table that the `search_path` of the session gives | the table of `public`; write `.use <schema>` | `search_path` in the role, the database or the connection string |
| The columns of a dump | those of the database | the declared ones, under their declared names, in the order of the schema file | programs that read the files |
| `.dump` in a session whose `DateStyle`, `IntervalStyle`, `bytea_output` or `extra_float_digits` writes other texts | accepted | refused; the message has the `SET` to run ([the settings](./ddl-helpers.md#settings-that-an-export-refuses)) | these settings |
| The target of `.dump` | a pipe, a device, a link to nothing, or a file in a folder that takes no new file was accepted | refused; the disk needs room for two files | `/dev/stdout` and pipes after `.dump` |
| A schema file that the adapter does not accept as a whole for the `--casing` in use, such as one with a table `user-tags` | both commands worked for the other tables | both refuse every table, as NQL does; take the table out of the schema file | table names that are not SQL identifiers |
| The messages | `Loaded 4 rows into notes (separator: ',', header: yes)` | `Loaded 4 rows into public.notes`, `Dumped 4 rows, 2 columns from public.notes to notes.csv` | `output.contains` in assertion files |
| A `DbConnection` that a program gives to `processDotCommand` of `@dbsp/cli/batch` | no `runTransfer()` | a new operation, `runTransfer()`, which both commands need: without it, they refuse | objects typed `DbConnection` |

### A column declared with a `serial` word is an `autoIncrement` column

`dbType: 'serial'`, `'smallserial'`, `'bigserial'` and their numbered names, such as `'serial4'`, now mean on PostgreSQL what
`autoIncrement: true` means ([#2194](https://github.com/oorabona/db-semantic-planner/issues/2194)). You are concerned if your
schema has one of these words:

```bash
grep -rnEi "dbType: *['\"](small|big)?serial" src
```

| Change | Before | Now |
|---|---|---|
| The column of the database has the integer type, no sequence of its own and no default | `dbsp verify` and `comparePgDatabaseSchema()` found no difference, and `migratePg()` adopted the table; an `INSERT` without the column failed | reported as `alter_column_auto_increment`, and `migratePg()`, `dbsp migrate` and `dbsp apply` refuse to start: correct one of the two sides, as below. `dbsp apply` says only that the shape differs: run `dbsp verify` for the reason |
| The same column with a constant default | reported as a change of the default | reported as a missing sequence |
| The same declaration, or `autoIncrement: true`, with `nullable: true` and no default | `generateDDL()` created the `serial` column, which PostgreSQL made `NOT NULL`, and refused the other; a comparison accepted both | `createPgPhysicalModel()`, and so every creation, comparison and migration, refuses both with `AutoIncrementNullableColumnError`; remove `nullable: true`. A query still accepts them |
| A table that `migratePg()`, `dbsp migrate` or `dbsp apply` creates with such a column, without `autoIncrement: true` beside the word | refused after the creation, and nothing stayed | created |
| The SQL for `serial4`, `serial8` and `serial2` | the same word, in capitals | `SERIAL`, `BIGSERIAL` and `SMALLSERIAL`, which PostgreSQL reads as the same |
| A run that `dbsp apply` recorded for such a table and did not execute | refused when it was executed; with `autoIncrement: true` beside the word, executed | the first is still refused, and nothing stays. The second works, but is refused when the table was created in the meantime from the same file with this version. Record a new run |
| `returning(..., { matchInput: true })` on a key declared with such a word | refused: the key is not generated by a sequence | works |
| A table, an index or a sequence declared with the name that PostgreSQL gives to the sequence of an `autoIncrement` column, such as `items_n_seq` | `createPgPhysicalModel()` refused the model with `PgPhysicalNameCollisionError` | accepted: PostgreSQL gives the next free name to the sequence. The script of `generateDDL()` stops with an error of PostgreSQL when `items_n_seq` is a table that comes after `items`, or an index of any table, as the indexes come after all the tables: declare such a table first, or give the index another name. A sequence that got another name, such as `items_n_seq1`, comes back from `dbsp introspect` as a default of the column, not as `autoIncrement`. The inventory of `PgPhysicalModel` no longer has the sequences that PostgreSQL names |

Run `dbsp verify`, or `migratePg()` with `mode: 'check'`, before you deploy. When a column is reported, decide which side is
right. If nothing generates its values, declare the integer type alone: `{ type: 'integer', dbType: 'int4' }`. If the
database should generate them, give the column its sequence. First look whether it owns one already:
`SELECT pg_get_serial_sequence('items', 'n');`. The examples are for a column `n` of `items` that is already `NOT NULL`.

**The column owns no sequence.** Create one that starts above the rows:

```sql
BEGIN;
LOCK TABLE items IN ACCESS EXCLUSIVE MODE;
CREATE SEQUENCE items_n_seq AS integer OWNED BY items.n;
SELECT setval('items_n_seq', GREATEST(max(n)::bigint, 0) + 1, false) FROM items;
ALTER TABLE items ALTER COLUMN n SET DEFAULT nextval('items_n_seq');
COMMIT;
```

The lock keeps the other sessions out until the end, so that no row takes the next number in between. After `AS`, write the
integer type of the column. When the column already holds the largest value of its type, `setval()` refuses the next one and
nothing stays: change a `smallint` or `integer` column and its declaration to `bigint` first. A `bigint` column that is full
needs other keys. Keep the name `<table>_<column>_seq`, the one that `SERIAL` gives: `dbsp introspect` then writes
`autoIncrement: true`.

**The column owns a sequence and lost its default.** Put the default back, with the name that `pg_get_serial_sequence()`
gave. The counter of the sequence stays where it is, above the numbers of rows that were deleted since; the `SELECT`
moves it forward when rows were added beyond it, and never back:

```sql
BEGIN;
LOCK TABLE items IN ACCESS EXCLUSIVE MODE;
SELECT setval('items_n_seq', max(n)) FROM items HAVING max(n) >= (SELECT last_value FROM items_n_seq);
ALTER TABLE items ALTER COLUMN n SET DEFAULT nextval('items_n_seq');
COMMIT;
```

### A built-in type is the same under each of its names

A comparison read the name of a built-in type as text in more cases than PostgreSQL does
([#1888](https://github.com/oorabona/db-semantic-planner/issues/1888)).

| Declared `dbType` | Column of the database | Before | Now |
|---|---|---|---|
| a built-in type with its schema, such as `pg_catalog.uuid` or `pg_catalog.numeric(10,2)` | the same type | `alter_column_type` at every comparison, and `migratePg()` refused to create the table | no difference |
| `char`, `character`, `nchar` and `bit` without a length, which mean a length of 1, and `float(10)` or `float(53)` | the same type | the same false change and the same refusal | no difference |
| `char` or `character` | `bpchar` without a length, which holds a text of any length | no difference | `alter_column_type`, and `migratePg()` refuses it; write `dbType: 'bpchar'` |
| `bit` | `"bit"`, which has no length and holds any number of bits; PostgreSQL writes it so in its own dumps | no difference, and `dbsp introspect` wrote `bit`, so a copy of the table held one bit | `alter_column_type`; write `dbType: '"bit"'`, as `dbsp introspect` now does |

`numeric(5)` is also `numeric(5,0)`, `dec` is `numeric`, and `char varying`, `nchar varying` and
`national character varying`, which were refused as unsafe names, are `varchar`. The TypeScript type of a column follows:
`dec` is read as a `string`, and an array of each of them as an array.

A value of a `char(n)`, `character(n)`, `nchar(n)` or `bpchar(n)` column that an NQL program binds and compares later is now
compared as the column is, without the spaces that fill it: `where v = 'ab'` finds the row that it lost before.

`dbTypesEqual()` of `@dbsp/adapter-pgsql` answers in the same way, for the types that it lists.

These names stay out:

- An array by its catalog name, such as `_int4` or `_text`, and a built-in name in double quotes, such as `"int4"`, `"text"`
  or `"varchar"(20)`: reported as another type, and refused by `migratePg()`. For the usual types, the message gives the spelling to write:
  `For the built-in type, write integer[]`. It gives none for `bit`, `"char"` and `interval` with a number.
- `national char(n)` and `national character(n)`: refused as unsafe names. Write `char(n)`.
- A type of `pg_catalog` that dbsp does not list, such as `regdictionary`, `aclitem` or `regcollation`: a comparison and a
  creation know it with and without its schema, and `dbTypesEqual()` does not.
- `pg_catalog.interval(4)`: PostgreSQL reads the number as a set of fields, here `interval year`, not as a precision. Write
  `interval year` to keep that type, or `interval(4)` for four decimals of a second.

### The intents of `fullTextSearch()`, `textScore()` and a range tuple

The helpers, their imports and their calls are the same, and so is the SQL of the PostgreSQL adapter, except for the two
refusals in the table. What changes is the intent that the helpers build
([#1692](https://github.com/oorabona/db-semantic-planner/issues/1692)): it says what you ask, and no longer holds the
PostgreSQL functions that answer it. You are concerned if a hook, or other code, reads these intents, or if you
wrote an adapter.

| Change | Before | Now | Find it |
|---|---|---|---|
| `fullTextSearch({ query, tableAlias, fields })` | a `customOp` `@@@` between the row and the calls `paradedb.boolean`, `paradedb.boost` and `paradedb.parse` | `{ kind: 'operation', name: 'textSearch', row, fields }`; `row` is the reference `<tableAlias>.*`, and each field has its `name`, its `boost` and its `words`, the query as an expression | `'@@@'`, `'paradedb.` in hooks |
| `textScore(keyField)` | a `customFn` named `paradedb.score` | `{ kind: 'operation', name: 'textScore', keyField }` | `'paradedb.score'` in hooks |
| The tuple of `rangeOverlaps()`, `rangeContains()` and `rangeContainedBy()` | a `customFn` named like the range type, on the right of the operator | `{ kind: 'operation', name: 'range', rangeType, lower, upper }`, at the same place. The object form is unchanged | `'daterange'` and the other range types in hooks |
| The type `ExpressionIntent` | | has one more kind, `operation`: a `switch` that must cover every kind needs a case for it | `ExpressionIntent` |
| `fullTextSearch()` with `fields: []` | `ARRAY[]` in the SQL | refused: `Operation 'textSearch' has no field to search.` | `fields` built by a program |
| `fullTextSearch()` with an array that has a hole | refused with another message | refused: `Operation 'textSearch' has no field at index 0.`, with the index of the hole | the same |
| `star()` as the key of `textScore()` or as a bound of a tuple, in `orm.selectExpression()` | `paradedb.score(*)`, or `*` as a bound of the range, in the SQL | refused: `selectExpression() cannot read column '*'` | `star()` in `selectExpression(` |
| `op('@@@', ...)` and `fn('paradedb.score', ...)` with `@dbsp/adapter-sqlite` | refused, with the advice to use `fts5Match()` or `fts5Score()` | refused like any other expression that SQLite does not compute; `fullTextSearch()` and `textScore()` keep the advice | tests on the message |

A hook that looked for a search now reads its name:

```typescript
import { createHookManager } from '@dbsp/core';

const searches: string[] = [];
const hooks = createHookManager().beforeQuery(({ intent }) => {
  const where = intent.where;
  if (
    where?.kind === 'expression' &&
    where.expr.kind === 'operation' &&
    where.expr.name === 'textSearch'
  ) {
    searches.push(where.expr.fields.map((field) => field.name).join(', '));
  }
  return undefined;
});
```

An adapter compiles an operation with the functions of its database, or refuses it before it runs any SQL. If you wrote an
adapter, its compiler must check each operation that it compiles, and refuse a `name` that it does not know and an operation
that lacks a part. Core makes these checks on some paths only, such as a condition, so an operation can reach the adapter
unchecked.
