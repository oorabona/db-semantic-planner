# SQLite adapter

This private workspace package requires Node.js 24 or newer. The caller owns the
database returned by `openSqliteDatabase()` and closes it.

## Create and inspect a schema

From a built workspace, pass the model from `schema()` to `generateDDL` and
execute the returned statements on a SQLite connection you own. `introspect`
reads that connection's `main` catalogue.
Finish any active write statement on the connection before calling
`introspect`.

```js
import { schema } from '@dbsp/core';
import { compareSchemata, generateDDL, introspect, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const employees = schema({
  employees: {
    id: { type: 'integer', autoIncrement: true },
    name: 'string',
  },
});
const database = openSqliteDatabase();
try {
  for (const statement of generateDDL(employees.model)) database.exec(statement);
  database.prepare('INSERT INTO employees (name) VALUES (?)').run('Ada');
  const observed = introspect(database);
  const { changes, refusals } = compareSchemata(employees.model, observed);
  if (changes.length || refusals.length) throw new Error('The schema differs');
  console.log(JSON.stringify({
    columns: observed.tables.get('employees').columns.map(({ name }) => name),
    row: database.prepare('SELECT id, name FROM employees').get(),
    warnings: observed.warnings,
    changes,
    refusals,
  }));
} finally {
  database.close();
}
```

Generated tables use SQLite affinity and CHECK constraints for the supported
storage encodings. `introspect` reports observations it cannot represent in
`warnings` and leaves the rest of the catalogue readable. Physical column
declarations, raw default text and generated storage CHECKs remain in
`sqlite` alongside the ordinary model. A table with an unread column is
present in those facts even when it is absent from the model's `tables`.

Decimal columns in primary keys, unique constraints, unique indexes and
foreign keys require a declared scale such as `numeric(12,2)`. The adapter
encodes writes and literal defaults as fixed-scale text. When a migration adds
a scale to an unscaled decimal column, the rebuild encodes the copied values
at the declared scale and rolls back if the new key would contain duplicates.
For a SQL default on a decimal key, use a canonical text literal such as
`'1.00'` for `numeric(12,2)`. Schema generation and migration refuse unscaled
decimal keys and SQL defaults whose representation cannot be verified. Check
mode also reports these in existing managed tables.

`compareSchemata` reports structural changes from an authored model and a
snapshot produced by `introspect`. Check both `changes` and `refusals` before
treating a schema as aligned. A refusal names the table affected by an unread
fact, an unsupported declaration or an occupied SQLite name. Advisory warnings
identify native table modes, rowid generation and conflict policies the snapshot
observed. The comparison uses the captured data and can run after closing the
connection.

A translated `now()` uses SQLite's statement clock, so two writes in one
transaction can receive different times. Generated clock values use six
fractional places with SQLite's millisecond precision.

## Read rows

A wildcard returns the columns SQLite includes in `SELECT *`. The adapter
matches values to columns by position, and JavaScript determines the
enumeration order of the returned object's keys. Fields absent from the ORM
schema keep their native SQLite values, including `bigint` for integers. Use
`columns(['id', 'name'])` to return only the named fields. If the adapter reports
that a table changed while a read was starting, run the read again.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec("CREATE TABLE employees (note TEXT, id INTEGER, name TEXT); INSERT INTO employees VALUES ('new', 1, 'Ada');");
  const orm = createOrm({
    schema: schema({ employees: { id: 'integer', name: 'text' } }),
    adapter: createSqliteAdapter(database),
  });
  console.log(await orm.select('employees').first());
  // { note: 'new', id: 1, name: 'Ada' }
} finally {
  database.close();
}
```

## Migrate a database

Use `migrateSqlite` with the definition you pass to `createOrm`. Check reads
the live schema and returns `no-drift` or `would-apply` with the ordered plan.
Apply, the default, rereads after acquiring the SQLite writer. It commits
the schema changes and application steps together. Set `lockTimeoutMs`
to control the writer wait, which defaults to 5,000 milliseconds.
`no-drift` means the schema and steps have no pending work. Use
`PRAGMA foreign_key_check` to inspect existing rows for foreign key violations.

```js
import { schema } from '@dbsp/core';
import { migrateSqlite, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
const id = { type: 'integer', primaryKey: true };
try {
  await migrateSqlite(database, { schema: schema({ employees: { id, name: 'text' } }) });
  database.prepare('INSERT INTO employees (id, name) VALUES (?, ?)').run(1, 'Ada');

  const program = {
    schema: schema({
      employees: {
        id,
        name: { type: 'text', default: 'Unnamed' },
        note: { type: 'text', nullable: true },
      },
    }),
  };
  const plan = await migrateSqlite(database, program, { mode: 'check' });
  const outcome = await migrateSqlite(database, program);
  const check = await migrateSqlite(database, program, { mode: 'check' });
  console.log(JSON.stringify({
    plan: plan.kind === 'would-apply' ? plan.steps.map(({ kind }) => kind) : [],
    outcome: outcome.kind,
    check: check.kind,
    rows: database.prepare('SELECT id, name, note FROM employees ORDER BY id').all(),
  }));
} finally {
  database.close();
}
```

Check and apply list undeclared tables left in place in `unmanagedTables`.
Proposed table removals appear in the check plan. To remove an undeclared
table, pass its exact physical name in `allowDropTables`. For a retired column on
a declared table, pass its exact `table` and `column` in `allowDropColumns`.
For operations that remove rows or column values, review the reported losses,
then pass the accepted `planDigest` as `acceptedPlanDigest` to apply.
Use the same adapter build for check and apply, and check again after
rebuilding or upgrading. Apply refuses if the plan with data losses has changed.
On an existing table, adding or removing a column named `rowid`, `oid`, or
`_rowid_` is refused because it can change which field an existing definition
reads.

When native ALTER cannot make a type, default, or constraint change, the
plan shows a `rebuild_table` step. Apply creates a replacement, copies the
rows, and checks their SQLite values and storage classes before releasing the
original. It preserves compatible indexes, triggers, and views. A named
`SqliteMigrateRefusalError` identifies a dependency whose behavior cannot
be verified. For conversions that change stored values, the rebuild handles
adding a decimal scale as described above. Stage other value conversions in a
separate application migration. If the same table needs an early replacement
and another replacement to retire a column, use two migrations.

A step needs an `id`, a `digest`, and a `phase` of `before-generated-ddl`
or `after-generated-ddl`. The `after-generated-ddl` phase runs before the
opted-in removals. A `once` step supplies `apply(tx)`. An `assert` step also
supplies read-only `inspect(tx)`, returning `healthy` or `unhealthy`. An
unhealthy assertion runs its repair and is inspected again before commit.
The table `__dbsp_migration_steps` is reserved for receipts. Use a new step
ID when changing a recorded step's digest. The step's ORM sees the supplied
schema. Migration captures the model, default filter map, and step descriptors
at entry. The application owns the values inside its filters and callbacks.
When a step needs data from a table or column being retired, transfer
that data in a migration whose schema still declares the source, then retire
the source in a separate migration. A step reading a table with a pending
column retirement selects its retained columns explicitly.

Automatic `CASCADE`, `SET NULL`, and `SET DEFAULT` actions are suspended
during application steps in a rebuild. A guard refuses to modify a referenced
parent key while a child still needs one of those actions or `RESTRICT`.
Write the child effects first. `NO ACTION` and child-side reference checks
wait until the end of the rebuild. An INSERT can create the child before
its parent during an application step. A step that depends on immediate
foreign-key behavior can run in a preceding migration. The migration checks
all references before committing the rebuild.
Foreign-key actions across different child tables of the same parent can run
in a different order after a rebuild.

Use the callback's `tx` for all database work during a migration. The caller
owns the database and closes it when finished. A check or migration ends the effect of
`defer_foreign_keys` at commit or rollback, as any SQLite transaction does.

## Assignment values

The internal assignment codec takes a logical column from `schema()`. The
explicit `dbType` sets the storage format. Call the codec before binding
an assignment or rendering a literal default.

Run this example from within the package's source tree.

```ts
import { schema } from '@dbsp/core';
import { openSqliteDatabase } from './src/index.js';
import { encodeSqliteValue } from './src/values/encode.js';

const definition = schema({
  invoices: { amount: { type: 'decimal', dbType: 'numeric(4,2)' } },
});
const amount = definition.model.getTable('invoices')?.columns[0];
if (!amount) throw new Error('Missing amount column');

const db = openSqliteDatabase();
try {
  db.exec('CREATE TABLE invoices (amount decimal_text(4,2))');
  db.prepare('INSERT INTO invoices VALUES (?)')
    .run(encodeSqliteValue(amount, '1.235'));
  console.log(db.prepare('SELECT amount FROM invoices').get()?.amount); // '1.24'
} finally {
  db.close();
}
```

For exact integers, use `bigint` or integer text if the value is outside
JavaScript's safe integer range. Decimals round to the declared scale before
being stored as text. Dates use `YYYY-MM-DD`. An explicit `timestamp` stores
civil time. The `timestamp` shorthand and explicit `timestamptz` store UTC
instants. The codec preserves fractional seconds up to six digits in text.

JSON document text keeps its original bytes. Use `'null'` for a JSON null and
`null` for SQL NULL. Lists keep null elements and store 64-bit integer elements
as decimal strings. The codec refuses unsupported declarations, including
custom types and single-precision floats, with the column and type in the error.

## Borrow a connection

Build the package, then run this example from within the workspace. Node 24.4
or later supports the connection-level `readBigInts` option used here.

```ts
import { DatabaseSync } from 'node:sqlite';
import { createOrm, like, schema } from '@dbsp/core';
import { createSqliteAdapter } from '@dbsp/adapter-sqlite';

const database = new DatabaseSync(':memory:', { readBigInts: true });
try {
  database.exec('CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT)');
  const definition = schema({
    employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
  });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  await orm.transaction(async (tx) => {
    await tx.insert('employees').values({ id: 1, name: 'Ada' }).execute();
    console.log(await tx.select('employees').where(like('name', 'A%')).forUpdate().all());
  });
} finally {
  database.close();
}
```

Use the `main` database with UTF-8 encoding, binary text columns and foreign
keys enabled. Keep the connection's `returnArrays` option at `false`. Give the
adapter exclusive use of the borrowed handle while its operations are in
progress. Use the callback's `tx` and await its operations.
The adapter reads its own metadata independently of the connection's
`readBigInts` default. Your statements retain the mode you chose.
An authorizer installed on that handle must allow the adapter's transaction
statements and PRAGMAs.
Two transactions on the same connection run one at a time, and nested
transactions use savepoints.

A read-write transaction on a writable connection obtains the SQLite writer
before entering its callback.
Set `lockTimeoutMs` to allow a bounded wait for another writer, or use
`readOnly: true` for a read-only transaction. Isolation requests use SQLite's
serializable isolation.

The ORM supports column projections, scalar filters, flat joins and ordinary
inserts, updates, deletes and upserts. For the same page across engines,
order by a total key such as a primary key. Decimals, JSON and lists support
projection, assignment and null tests in this version. Use the native
connection for schema setup before starting ORM work.

SQLite quotes declared names and aliases and uses the model's exact logical
names. Text compares and sorts with binary collation. For matching text order
in PostgreSQL, use a binary collation there too. SQLite places NULLs as
PostgreSQL does by default, last for ascending order and first for descending
order. Use explicit NULL placement when the query needs a different order.
Membership filters use SQLite's `json_each` table function. Keep that name
available in the connection's temporary schema.

Case-sensitive LIKE uses binary matching. Case-insensitive LIKE lowercases both
sides, with letters following the Unicode version of Node. The lowercase
operation runs per row, so an ordinary index cannot serve it.

Use forUpdate() in a writable transaction. SQLite uses writer admission for
skipLocked() and noWait(), so a second connection waits according to
lockTimeoutMs, which defaults to zero. A standalone forUpdate() read releases
the writer when its statement finishes. The adapter verifies lock eligibility
with a zero-row write before the first locking read of a table on a connection.
Use a writable connection and a table that accepts that check. A queue must
change a selected job's eligibility before committing the claim.

## JSONB filters and one row per group

On a declared JSONB column, `->` extracts JSON and `->>` extracts text.
A text selector addresses one key, and an integer literal selects an array
element. Use `@>` with a bound JSONB value to test containment. Compare `->>`
with a literal or bound text value. JSONB operators use SQLite's limit of
1,000 nested containers. Store list elements in a related table to filter on
them.

`distinctOn()` keeps the first row in each group after filtering. Use supported
root columns or their projected aliases for grouping and ordering. Start the
order with the grouping columns, and add a tie breaker when the selected row
must be predictable. Limit and offset apply to the selected rows. Grouping by
decimals requires a declared scale, and external writes must use the adapter's
canonical fixed-scale text. JSON, JSONB and lists cannot serve as group keys.
For `distinctOn()` ordering, use integer, floating-point, text or temporal
columns.

```js
import { cast, createOrm, exprRef, literal, op, param, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE employees (id INTEGER PRIMARY KEY, department TEXT, points INTEGER, details jsonb_text);
    INSERT INTO employees VALUES (1, 'sales', 9, '{"active":true,"label":"Ada"}'),
      (2, 'sales', 5, '{"active":true,"label":"Bo"}');
  `);
  const definition = schema({ employees: {
    id: 'integer', department: 'text', points: 'integer', details: 'jsonb',
  } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.select('employees')
    .columns(['id', op('->>', exprRef('details'), literal('label')).as('label')])
    .where(op('@>', exprRef('details'), cast(param('{"active":true}'), 'jsonb')))
    .distinctOn('department')
    .orderBy('department').orderBy('points', 'desc').orderBy('id')
    .all();
  console.log(JSON.stringify(rows)); // [{"id":1,"label":"Ada"}]
} finally {
  database.close();
}
```

## Join related rows

Use a declared relation to join its target and alias any related columns you
want in the flat result. A left join keeps root rows with no matching target.

```js
import { createOrm, eq, existsSubquery, exprRef, outerRef, ref, schema, subquery } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE employees (id INTEGER PRIMARY KEY, departmentId INTEGER REFERENCES departments);
    INSERT INTO departments VALUES (1, 'Sales');
    INSERT INTO employees VALUES (1, 1), (2, NULL);
  `);
  const definition = schema({
    departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
    employees: {
      id: { type: 'integer', primaryKey: true },
      departmentId: ref('departments', { as: 'department', nullable: true }),
    },
  });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.select('employees')
    .join('department', { type: 'left' })
    .columns(['id', exprRef('department.name').as('departmentName')])
    .orderBy('id')
    .all();
  console.log(rows); // [{ id: 1, departmentName: 'Sales' }, { id: 2, departmentName: null }]

  const staffed = await orm.select('departments')
    .where(existsSubquery(subquery('employees').where(eq('departmentId', outerRef('id')))))
    .columns(['id', 'name'])
    .all();
  console.log(staffed); // [{ id: 1, name: 'Sales' }]
} finally {
  database.close();
}
```

Use a direct relation predicate such as `exists('department', { where: ... })`
to filter root rows without projecting related columns. Join aliases must be
distinct under SQLite's ASCII case-insensitive identifier matching. An explicit
`ON` condition can compare a declared column through `exprRef('alias.column')`.
SQLite sorts projected column aliases by their qualified sources. With
`columns(['*'])`, `orderBy(exprRef('id'))` sorts by the root `id`.

Use `.as('total', { js: 'number' })` to request a number for a named bigint or
decimal output. The adapter refuses values that conversion would change. To
sort exact decimals, select the values and sort them in your application.

Use `existsSubquery()` for presence and `inSubquery()` for membership in `WHERE`.
You can nest up to three subquery levels, including aggregate scalars. Select one
declared column for membership and keep ordering and pagination out of its body. A NULL in the
body can make negated membership unknown for a row with no match. Build issued
bodies from the same ORM. SQLite takes the first row when a scalar subquery's
body returns several. The adapter refuses nonaggregate scalar subqueries. Run
a separate read when you need that scalar.

## Group rows and compute aggregates

Use `groupBy()` with named columns and `count`, `sum`, `avg`, `min` or
`max`. You can group or aggregate columns from a flat join. A projected
column outside an aggregate must appear in `groupBy()`. List the grouped
outputs in `.columns(...)`. Grouping and aggregate
`DISTINCT` accept integers, booleans, binary text and canonical fixed-scale
decimals.

`sum` and `avg` accept integer inputs. `min` and `max` accept integers or binary
text. Counts are bigint by default. Integer averages and sums of bigint
columns are exact decimal text. Use count or a sum over a smallint or integer
column to order groups numerically.

Use `having()` with a typed aggregate alias or a direct aggregate expression.
Use safe JavaScript integers as numeric literals. Bind a bigint or integer
text for exact thresholds beyond that range.
`filter()` restricts the rows an aggregate reads. `fn()` supports count, sum,
min and max with declared columns, and `fn('count', star())` counts rows.
For a filtered aggregate in a `DISTINCT` projection, order by its projected alias.

```js
import { count, createOrm, gt, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE employees (team TEXT);
    INSERT INTO employees VALUES ('sales'), ('ops'), ('sales');
  `);
  const definition = schema({ employees: { team: 'text' } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.select('employees')
    .columns(['team', count().as('members', { js: 'number' })])
    .groupBy(['team'])
    .having(gt('members', 1))
    .orderBy('members', 'desc')
    .all();
  console.log(JSON.stringify(rows)); // [{"team":"sales","members":2}]
} finally {
  database.close();
}
```

## Compute labels and integer values

Use `caseWhen()` in a projection, filter or sort. Its results can be int32
or text, with NULL allowed in either family. CASE uses the first matching
WHEN. For a DISTINCT read with a computed sort, sort the selected rows in your
application before applying pagination. For DISTINCT ON, sort the candidate
rows first, keep the first row in each group, then paginate.
Give a numeric CASE at least one branch with a typed int32 result, such as
an int32 column or literal, to establish its result type on both databases.

Use `op('+', ...)` and `op('-', ...)` with int32 operands, and
`fn('mod', value, divisor)` with a nonzero int32 literal divisor.
Use an int32 column or literal when adding or subtracting bound values.
Each integer comparison needs at least one typed operand. A numeric parameter
takes the width of the integer operand it is compared with, including an
integer aggregate in `HAVING`. An integer literal keeps its own width.
Use computed predicates in the outer query.
Use an ordinary column predicate in a membership or presence subquery.
`cast(count(), 'int')` returns a JavaScript number for each explicit or
implicit group. SQLite can carry an arithmetic intermediate past the point
where PostgreSQL raises an int32 overflow error, and the adapter checks
declared int32 outputs when decoding.

```js
import { caseWhen, createOrm, eq, exprRef, literal, op, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec("CREATE TABLE employees (id INTEGER, team TEXT, starting INTEGER, ending INTEGER); INSERT INTO employees VALUES (1, 'sales', 2, 5), (2, 'support', 3, 3)");
  const definition = schema({
    employees: { id: 'integer', team: 'text', starting: 'integer', ending: 'integer' },
  });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const span = op('+', op('-', exprRef('ending'), exprRef('starting')), 1);
  const label = caseWhen(eq('team', 'sales'), literal('client')).else(literal('internal'));
  const rows = await orm.select('employees')
    .columns(['id', label.as('label'), span.as('span')])
    .where(span.gt(1))
    .orderBy('span', 'desc')
    .all();
  console.log(JSON.stringify(rows)); // [{"id":1,"label":"client","span":4}]
} finally {
  database.close();
}
```

## Compare rows with an aggregate scalar

Use a single `count`, `sum`, `avg`, `min` or `max` over the scalar's own table.
Project it with `.asExpr()` or compare a column directly to the scalar in
`WHERE` or an `existsSubquery()` body. Keep grouping, `HAVING` and pagination
out of the scalar body. Project an independent scalar when the enclosing read
aggregates its rows. Count returns `0n` for an empty match. Order by the
projected alias to sort on a count.

Use `withCte()` to name one ordinary or grouped read. List the columns on both
sides of the binding. Use a separate statement for a locking read.

```js
import { count, createOrm, eq, schema, subquery } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE employees (team TEXT);
    INSERT INTO employees VALUES ('sales'), ('ops'), ('sales');
  `);
  const definition = schema({ employees: { team: 'text' } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const totals = orm.select('employees').columns(['team', count().as('members')]).groupBy(['team']);
  const rows = await orm.withCte('totals').as(totals).query((db) =>
    db.select('totals').columns(['team', 'members'])
      .where(eq('members', subquery('totals').max('members'))),
  ).all();
  console.log(rows); // [{ team: 'sales', members: 2n }]
} finally {
  database.close();
}
```

## Write rows

Use the insert, update, delete and upsert builders with scalar assignments.
Ask for declared columns with `.returning(...)`, or use `.affectedRows()`
to count the rows changed by the statement. Returned rows have no guaranteed
order. If the adapter cannot decode returned values, it rolls back that statement.

```js
import { createOrm, eq, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec("CREATE TABLE employees (id INT PRIMARY KEY, label TEXT DEFAULT 'New')");
  const definition = schema({ employees: {
    id: { type: 'integer', primaryKey: true },
    label: { type: 'text', nullable: true, default: 'New' },
  } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const inserted = await orm.insert('employees').values([{ id: 1 }, { id: 2 }])
    .returning(['id', 'label']).execute();
  console.log(inserted.toSorted((a, b) => a.id - b.id));
  console.log(await orm.update('employees').where(eq('id', 2))
    .set({ label: undefined }).returning(['id', 'label']).execute());
} finally {
  database.close();
}
```

Omit a field to use its default or let SQLite allocate a generated key. An
explicitly present `undefined` is treated as SQL NULL. In a multi-row insert or
upsert, give each row the same fields. To use different defaults, group rows by
their field lists and write all groups in one transaction. This form uses one
SQL statement for each group.

Upsert takes the columns of a declared primary or complete unique key. For
multiple `doUpdate()` rows, supply distinct, non-null integer, text or UUID
key tuples. Use one row per statement when changing a conflict key or a column
referenced by a value-changing `ON UPDATE` action. Use `.transaction(callback,
{ lockTimeoutMs })` to set how long a writer may wait for a competing connection.
A standalone write that returns rows uses a zero writer lock timeout.

Use `fn('now')` with a timestamp field to store the statement time, as with a
translated `now()` column default. SQLite can advance that time between
statements in a transaction. PostgreSQL uses the transaction start time.

| Write form | SQLite behavior |
| --- | --- |
| Multiple upsert rows with a conflict predicate that rereads the target table | Refused. Use one statement per row if later rows should see earlier changes. |
| Upsert into a table named `excluded` | Refused. Use a different table name. |

## Unsupported SQL constructs

Use the default `main` schema. The SQLite adapter refuses `withSchema()`
when you select a schema. Compilation refuses authored window expressions and
native array expressions. For a window, project the input columns and compute
the result in your application. For membership, use a scalar membership
filter. List columns and JSON documents support assignments and projections.

```js
import { createOrm, inArray, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec('CREATE TABLE employees (id INTEGER PRIMARY KEY)');
  const definition = schema({ employees: { id: { type: 'integer', primaryKey: true } } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  await orm.insert('employees').values({ id: 1 }).execute();
  console.log(await orm.select('employees').where(inArray('id', [1, 3])).all());
} finally {
  database.close();
}
```
