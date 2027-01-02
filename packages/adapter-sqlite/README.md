# SQLite adapter

This private workspace package requires Node.js 24.22.3 or newer.

## Open a database

Pass a database path to `createSqliteAdapter` to give the adapter its own
SQLite connection on a worker thread. Use `':memory:'` for an in-memory
database. The adapter opens the database and runs its SQLite statements on
the worker. Call `close()` to drain accepted work and release the connection.
Pass an already-open connection to use SQLite's `file:` URI options.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, introspect, migrateSqlite } from '@dbsp/adapter-sqlite';

const definition = schema({
  employees: {
    id: { type: 'integer', primaryKey: true },
    name: 'text',
  },
});
const adapter = createSqliteAdapter(':memory:');
try {
  await migrateSqlite(adapter, { schema: definition });
  const orm = createOrm({ schema: definition, adapter });
  await orm.insert('employees').values({ id: 1, name: 'Ada' }).execute();
  const id = 1;
  const rows = await orm.nql`
    with picked as (employees | where id = ${id} | select id, name)
    picked | select id, name
  `.all();
  console.log(rows);
  console.log((await introspect(adapter)).getTable('employees').name);
} finally {
  await adapter.close();
}
```

The NQL `WITH` read binds `id` through the template tag. Its named query
exposes `id` and `name` to the final read.

### Run NQL in the CLI

With `@dbsp/cli`, its REPL peer `pg`, and a built or linked
`@dbsp/adapter-sqlite` available in your project, run a batch against an
existing SQLite file or open the interactive terminal attached to it. The CLI
loads the project's `dbsp.schema.ts` by default.

```sh
dbsp repl --db sqlite:team.db --eval 'employees | select id, name | order by id' --format json
dbsp repl --dialect sqlite --eval 'employees | select id, name | order by id'
dbsp repl --db sqlite:team.db --schema dbsp.schema.ts
dbsp repl --dialect sqlite --schema dbsp.schema.ts
```

Use `--input` for a batch file and `--assert` to check its results. Batch input
takes NQL and the `.dump`, `.load`, `.exit` and `.quit` commands. For a confirmed NQL write,
`affectedRows` counts the changes and `rowCount` counts the final returned rows.
Batch JSON keeps projected column names when the last statement returns no
rows and writes typed `bigint` values as decimal strings. Use physical table
and column names in your schema file. `--casing none` selects them explicitly.
Schema default filters are omitted, as in the PostgreSQL REPL.

The `--dialect sqlite` selector previews SQL without opening a file. In a
connected interactive session, type `.exec on` or start with `--exec` to run
queries. An NQL write also needs a trailing `!`. `.tables`, `.schema` and
`.relations` describe the loaded schema. Use `.sql` or a leading `!` to send
one native SQLite statement, then use `.natural` to return to NQL from SQL mode.
Pasted input stays in the editor until Enter. Submit terminal commands on their
own.

The interactive table shows the names of empty-result columns, the exact digits
of large SQLite integers, and blobs as SQLite hex literals. Line breaks inside
cells appear as escapes. A literal `\n` can look like an escaped line break.
Native SQL reports completion and shows the returned rows. The inspection
views label NQL program SQL and parameters from the compiler as a preview.

Use `.quit` or Ctrl-C to leave. While a statement runs, the first Ctrl-C discards
queued input and waits for the statement; during a `.dump` or a `.load`, it stops
the transfer and closes the session, but lets the last copy of a `.dump` into its
target end. A second Ctrl-C restores the
terminal and ends the process. Reopen the database to check the outcome before
retrying a write that had no result. SQLite runs each supported NQL program in
the adapter's own transaction. Use `.dump` and `.load` to write a table to a CSV
file and back, and the native SQLite shell for manual transactions.

### Generate and inspect schema from the CLI

Use the same linked adapter to generate SQLite DDL, check an existing file for
drift, or write a Schema DSL from its catalogue.

```sh
dbsp generate ddl --dialect sqlite --schema dbsp.schema.ts --out schema.sql
dbsp verify --db sqlite:team.db --schema dbsp.schema.ts --json
dbsp introspect --db sqlite:team.db --out recovered.schema.ts
```

These commands use physical names in `main`. Verification and introspection
open the supplied file read-only. SQLite may use its usual WAL sidecars. Verify
exits with status 1 for drift or for a catalogue refusal and reports both in its
JSON result. A recognized SQLite migration receipt table stays out of the
comparison and the recovered DSL. A conflicting object at that address stops
the observation and returns a catalogue error.

Choose an output path separate from the input schema, the database and its
SQLite auxiliary files. Output paths follow the filesystem, including symlinks
in parent paths.
In the database directory, the database and auxiliary names are reserved
regardless of letter case.

Introspection recovers supported table declarations, including readable
indexes, named checks and foreign key definitions. Views, triggers and the
names of foreign key constraints are outside the DSL export. Use `verify` with
the recovered schema to see differences before using it as a new declaration.
DDL emission can add storage checks and lookup indexes or make primary key
columns explicitly required. Native `STRICT` and `WITHOUT ROWID` options appear
as catalogue diagnostics. Use `--no-db-type-comments` to omit the observed
type declarations from the generated comments.

### Check and apply SQLite migrations from the CLI

```sh
dbsp migrate ./dbsp.schema.ts --db sqlite:team.db --check --format json
dbsp migrate ./dbsp.schema.ts --db sqlite:team.db --apply --format json
```

Check is the default. It requires an existing file, opens it read-only, and
exits with status 2 when it has a plan, 0 when there is no drift, or 1 on error.
SQLite may use its usual WAL sidecars during a check.
Apply calculates the plan against the current file under the write lock. It can
create a missing file and leaves unmanaged tables in place. Apply exits with
status 0 on success or 1 on failure. Migration uses `main` and the names as
written in the schema. `--format json` reports the outcome and exit code.
Apply refuses a plan that removes data or rounds decimals. Use `migrateSqlite` in
application code to accept such a plan, or to run migration callbacks.

Keep `@dbsp/adapter-sqlite` external in your bundler so its installed worker
file stays alongside the package. Node applications can use ESM `import`
or CommonJS `require`.

A worker failure ends the adapter. The error indicates when a commit or a
raw SQL statement may have run before the worker lost its acknowledgement.
`close()` refuses new root work, and the availability checks still describe the
adapter as configured for execution.

In a driver probe on Node 24 and 26, 10,000 individually awaited inserts in
one transaction took about 0.08 ms per write on the worker and 0.01 ms direct.
A single multi-row insert shares its worker round trip across all rows.

## Read exact scalars with NQL

An ordinary read can project Boolean, text, integer and exact decimal
literals, extract a key from a declared JSONB column, and compare a
stored decimal with a calculation.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  const definition = schema({
    products: { sku: 'text', price: 'decimal', stock: 'integer', details: 'jsonb' },
  });
  database.exec(`
    CREATE TABLE products (sku TEXT, price TEXT, stock INTEGER, details TEXT);
    INSERT INTO products VALUES
      ('A', '20.0000000000000001', 10, '{"unit":"box"}'),
      ('B', '20', 10, '{"unit":"pack"}');
  `);
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.nql`products | where price > stock * 2
    | select sku, 1.50 as sample, details ->> 'unit' as unit,
      case when price > 20 then 'above' else 'equal' end as band`.all();
  console.log(JSON.stringify(rows));
  // [{"sku":"A","sample":"1.50","unit":"box","band":"above"}]
} finally {
  database.close();
}
```

Declared fixed-precision and unscaled decimals both support the existing
scalar comparison rules in CASE conditions. See the
[NQL compatibility table](../docs/nql/index.md#sqlite-compatibility) for
the admitted JSONB, decimal and range forms.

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
    name: { type: 'string', unique: true, default: 'Ada' },
  },
});
const database = openSqliteDatabase();
try {
  for (const statement of generateDDL(employees.model)) database.exec(statement);
  database.exec('INSERT INTO employees DEFAULT VALUES');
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

### Read the schema of an existing file

`getSchemaFromDb()` of `@dbsp/core` builds a schema from the file when the program
starts, as it does on PostgreSQL: tables, columns, keys, relations, enums, named CHECK
constraints and indexes. Pass it to `createOrm()`. The names of the relations follow the
[same rules](../docs/guide/schema.md#names-in-an-introspected-schema).

```js
import { createOrm, getSchemaFromDb } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE employees (id INTEGER PRIMARY KEY, department_id INTEGER REFERENCES departments);
    CREATE TABLE visits (id INTEGER PRIMARY KEY, made DATETIME);
    INSERT INTO departments VALUES (1, 'Sales');
    INSERT INTO employees VALUES (7, 1);
  `);
  const adapter = createSqliteAdapter(database);
  const db = await getSchemaFromDb(adapter, { exclude: ['audit_*'] });
  const orm = createOrm({ schema: db, adapter });
  console.log(JSON.stringify(await orm.select('employees').include('department').all()));
  console.log(db.warnings.filter((warning) => warning.includes('visits')).join());
} finally {
  database.close();
}
```

The example prints the employee with its department, and the warning about `visits`. SQLite keeps
the type that a table declares as text. The types that this adapter writes are read back, and so are
`INTEGER`, `INT`, `SMALLINT`, `BIGINT`, `REAL`, `TEXT`, `VARCHAR` and `BLOB`. An `INTEGER`
or `INT` column is read as a 32-bit integer. A table with another type, such as `DATETIME`, is left
out with the foreign keys that refer to it, because the file does not say how its values are
stored. Declare such a table with `schema()` if you know it.

An `INTEGER PRIMARY KEY` that is the rowid of its table is read as `autoIncrement: true`, because SQLite gives the
key of a row that has none. A comparison of this schema with the file finds no difference in that key, and a migration keeps it
as it is. A file that the schema creates has `AUTOINCREMENT`. One thing differs: without `AUTOINCREMENT`, SQLite
can give the number of the last row again after that row is deleted. A migration does not change that, also when you
wrote `autoIncrement: true` yourself.

`warnings` has at most one line for each fact of a table. It names:

- what is left out: these tables, views, indexes on expressions or with another collation, and CHECK constraints
  without a name or with the name that the DDL gives to its own CHECK;
- the columns that should have a storage CHECK of this adapter and do not. A read stops on a value of another type,
  such as an integer above 32 bits. A text column never has such a CHECK, so it is not named: SQLite can hold bytes
  there, and a read stops on them;
- a primary key that accepts NULL in the file, as SQLite allows outside `INTEGER PRIMARY KEY`. A table that the schema
  creates declares it NOT NULL;
- what a schema does not declare, such as `STRICT`;
- a timestamp column that the file fills with `CURRENT_TIMESTAMP`. That text is not the stored form of this adapter, and a
  read stops on it. A table that the schema creates writes the time in the stored form;
- a table that the schema cannot create, with the reason, such as a foreign key between two types. The table can
  still be read, and written where its keys allow it. An include through such a foreign key is refused.

Triggers are not named. The names of foreign keys and of primary keys are not read. The model that
`adapter.introspect()` gives has the same tables without relations. `tables` and
`exclude` take the names and patterns that the [guide](../docs/guide/schema.md#reading-a-schema-from-postgresql)
describes, and `schema` can only be `main`. The enums are those of the tables that you ask for. The table of migration
receipts is never read.

For primary keys, unique constraints, unique indexes and foreign keys, DBSP
encodes bound assignments and verifies that defaults use the same encoding.
When writing through native SQLite or retaining historical rows, preserve
that encoding in the stored values. Use the typed default, or a SQL literal
that already has the stored representation. A UUID literal uses
lowercase text, and an integer uses plain decimal digits with an optional sign.
Declare a scale for a decimal key. Use a typed default or canonical text in
SQL defaults on every decimal column, such as `'1.00'` for `numeric(12,2)`
or `'10'` for an unscaled decimal. Use a scalar column as the key when
storing a JSON or JSONB document.
On another column, a SQL literal that is the default of a date, time, timestamp or UUID
is written in its stored representation, and refused when it is not a value of the type.
The text that another SQL default gives is known only when a row uses it. A read that
compares such a column as a key (a group, a distinct value, a set operation, a
partition) checks each value with an adapter function, and stops on one that is not in
the stored representation, as a read of that value does. The check does not use an
index. An insert that reads the column from a table writes the stored representation.
A partial-index predicate runs in SQLite as written, so compare a UUID, date
or decimal with the text DBSP stores.

When a decimal declaration changes, a rebuild encodes retained values for the
destination precision and scale. A smaller scale rounds them, so `migrateSqlite`
then reports a loss of type `values` and asks for the `planDigest` of its check
before it applies. The migration rolls back if a value falls
outside the new range, a unique key would contain duplicates, or a retained
value does not fit another changed column type.

For a different key encoding, remove the key first. Use the native SQLite
connection in a separate transaction to normalize stored values and resolve
duplicates. Then change the type without the key and install the new key. Use
a replacement column if the existing type cannot hold the target encoding.
Use the same repair sequence for a noncanonical default and replace that
default when removing the key. Keep a primary key during the repair if the
table uses `WITHOUT ROWID`.

`compareSchemata` reports structural changes from an authored model and a
snapshot produced by `introspect`. Check both `changes` and `refusals` before
treating a schema as aligned. A refusal names the table affected by an unread
fact, an unsupported declaration or an occupied SQLite name. Advisory warnings
identify native table modes, rowid generation and conflict policies the snapshot
observed. The comparison uses the captured data and can run after closing the
connection.

For a named CHECK, native `CHECK ( sku <> 'out  of stock' )` matches the
declared predicate `sku <> 'out  of stock'`. Changing the literal to
`'out of stock'` still reports drift. Whitespace at the end of a trailing line
comment also counts as delimiter padding.

Schema generation, comparison and migration name the first unsupported table
field. SQLite has no row-level security: a schema that declares it with
`withRowSecurity()` of `@dbsp/adapter-pgsql` is refused here. Queries do not
refuse it, and apply no policy. Use a default filter for query selection or one
database file per tenant for isolation.

A translated `now()` uses SQLite's statement clock, so two writes in one
transaction can receive different times. Generated clock values use six
fractional places with SQLite's millisecond precision.

### Declared enums

Declare a scalar enum in the fourth argument of `schema()` and refer to it in
the column's `dbType`. SQLite stores labels as text. Each column has a named
CHECK whose list also records declaration order. `introspect()` reads that
definition back as an enum on a binary-collated TEXT column, including on an
existing STRICT table. An ordinary CHECK remains a CHECK.

```js
import { createOrm, gt, schema } from '@dbsp/core';
import { createSqliteAdapter, introspect, migrateSqlite, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const declareTasks = (labels) => schema({
  tasks: {
    id: { type: 'integer', primaryKey: true },
    phase: { type: 'text', dbType: { enum: 'status' }, default: 'queued' },
  },
}, undefined, undefined, { enums: { status: labels } });
const database = openSqliteDatabase();
try {
  const initial = declareTasks(['queued', 'active', 'done']);
  await migrateSqlite(database, { schema: initial });
  const adapter = createSqliteAdapter(database);
  const orm = createOrm({ schema: initial, adapter });
  await orm.insert('tasks').values([{ id: 1, phase: 'done' }, { id: 2, phase: 'queued' }]).execute();

  const expanded = declareTasks(['queued', 'active', 'held', 'done']);
  await migrateSqlite(database, { schema: expanded });
  const current = createOrm({ schema: expanded, adapter });
  await current.insert('tasks').values({ id: 3, phase: 'held' }).execute();
  console.log(introspect(database).enums.get('status').values);
  console.log(await current.select('tasks').where(gt('phase', 'active')).orderBy('phase').all());
  // ['queued', 'active', 'held', 'done']
  // [{ id: 3, phase: 'held' }, { id: 1, phase: 'done' }]
} finally {
  database.close();
}
```

Ordering and the four ordered comparisons use the declared label order.
Apply comparisons directly to declared table columns in typed reads and NQL.
Equality uses the label. When comparing two columns, use the same declared
enum. A captured NQL binding can carry enum labels and retain their ordering.
Apply the enum filter before binding the rows. Use equality conditions for
membership and another key for cursor pagination, set operations or
`DISTINCT ON`. Use a scalar enum with at least one distinct label, and keep
each name and label within 63 UTF-8 bytes. Write labels as values or bound
parameters. Set a default to a declared label, or to NULL for a nullable
column. Keep CHECK enforcement enabled when writing through native SQLite.

`migrateSqlite()` can insert one new label after an existing one, including an
append. It rebuilds all managed tables that use the changed enum together.
Deploy the expanded model to every typed reader and writer before writing the
first row with the new label. It can also remove one label: if a row still has
it, the CHECK of the replacement table refuses that row, and the migration
changes nothing. It refuses a rename, reordering, an addition before the first
label, and two changes of one enum in one migration.

On a SQLite table whose schema and migrations you manage in native SQL, a
matching expression index can serve enum ordering. Copy the CASE expression
from the query's `.dump().sql` and use the unqualified column in the index.
Refresh the expression index when the declaration order changes. DBSP
schema comparison and migrations refuse managed tables with expression
indexes.

## Check schema features in strict mode

Pass `unsupportedFeatures: 'error'` to `createOrm` to stop on the first
feature diagnostic from the adapter. `generateDDL` also checks DDL declarations
and expression shape. SQLite validates the generated SQL when it executes.
SQLite accepts ordinary table
CHECK constraints, explicit BINARY collations, ordinary BTREE and partial
indexes, and native foreign-key update actions. Strict mode refuses a composite
foreign key declared with `MATCH FULL` in the supplied model because SQLite
treats it as `MATCH SIMPLE`. Introspection reports omitted native foreign keys
in its warnings. This example opens an ORM with a partial unique index that
applies to employees with a positive ID.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, generateDDL, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const employees = schema(
  { employees: { id: { type: 'integer', primaryKey: true }, label: 'text' } },
  { employees: { indexes: [{ name: 'active_label', columns: ['label'], unique: true, where: 'id > 0' }] } },
);
const database = openSqliteDatabase();
try {
  for (const statement of generateDDL(employees.model)) database.exec(statement);
  const orm = createOrm({ schema: employees, adapter: createSqliteAdapter(database), unsupportedFeatures: 'error' });
  await orm.insert('employees').values({ id: 1, label: 'Ada' }).execute();
  console.log(JSON.stringify(await orm.select('employees').all()));
} finally {
  database.close();
}
```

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

Use `migrateSqlite` with the definition you pass to `createOrm`. Pass the
adapter when it owns the connection, or pass your native database when you
borrow one. Check reads
the live schema and returns `no-drift` or `would-apply` with the ordered plan.
Apply, the default, rereads after acquiring the SQLite writer. It commits
the schema changes and application steps together. Set `lockTimeoutMs`
to control the writer wait, which defaults to 5,000 milliseconds.
The owned worker uses SQLite's native lock wait. A borrowed connection uses
cooperative retries on the caller's event loop. `no-drift` means the schema
and steps have no pending work. Use
`PRAGMA foreign_key_check` to inspect existing rows for foreign key violations.
`migration-committed-cleanup-failed` means the changes committed and the
connection settings could not be restored. Open a new connection before
running more work.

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
For operations that remove rows or column values, or round decimals, review the
reported losses, then pass the accepted `planDigest` as `acceptedPlanDigest` to apply.
The digest accepts operations, which apply to the rows present when they run,
also those written after the check: a removed table takes its rows, a removed
column takes its values, and a smaller decimal scale rounds.
When a foreign key or a CHECK goes and its columns stay, the plan names it but
does not always show its whole definition, such as the `ON DELETE` action or the
expression. Read the definition in the file before you accept the plan.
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
separate application migration. A change of the kept columns and the removal of
a column that needs a replacement share one replacement when the program has no
application steps. With steps, they need one each, before and after the steps:
use two migrations.
A table can go in the same migration as the columns that refer to it. To remove
a key column that a remaining table refers to, remove the reference in a first
migration.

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

Use the callback's `tx` and typed builders during a migration. Inspections and
application steps, including their nested transactions, refuse native SQL.
The caller owns the database and closes it when finished. A check or migration
ends the effect of `defer_foreign_keys` at commit or rollback, as any SQLite
transaction does.

### Go back to the previous schema

To undo a migration, migrate to the former schema. Name what the migration had
added in `allowDropTables` and `allowDropColumns`, and review the losses:

```js
import { ref, schema } from '@dbsp/core';
import { migrateSqlite, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
const id = { type: 'integer', primaryKey: true };
const former = { schema: schema({ employees: { id, name: 'text' } }) };
const next = {
  schema: schema({
    teams: { id },
    employees: { id, name: 'text', team_id: ref('teams', { nullable: true }) },
  }),
};
try {
  await migrateSqlite(database, former);
  database.exec("INSERT INTO employees VALUES (1, 'Ada')");
  await migrateSqlite(database, next);
  database.exec("INSERT INTO teams VALUES (7); INSERT INTO employees VALUES (2, 'Grace', 7)");

  const added = {
    allowDropTables: ['teams'],
    allowDropColumns: [{ table: 'employees', column: 'team_id' }],
  };
  const plan = await migrateSqlite(database, former, { ...added, mode: 'check' });
  if (plan.kind !== 'would-apply') throw new Error('Nothing to undo.');
  const { applied } = await migrateSqlite(database, former, {
    ...added,
    acceptedPlanDigest: plan.planDigest,
  });
  console.log(JSON.stringify({
    applied,
    rows: database.prepare('SELECT * FROM employees ORDER BY id').all(),
  }));
  // {"applied":["drop_index:employees.idx_employees_team_id","rebuild_table:employees","drop_table:teams"],
  //  "rows":[{"id":1,"name":"Ada"},{"id":2,"name":"Grace"}]}
} finally {
  database.close();
}
```

The migration back gives the former schema, not values that are gone:

- A table that the first migration removed comes back empty. A removed column
  comes back with its default in every row, or NULL. The check lists the step
  that adds it, but no loss. If it is NOT NULL without a default, a table with rows refuses it.
- A decimal that was rounded keeps its rounded value.
- Triggers, views, and indexes or constraints that the schema does not declare
  do not come back with a removed table or column.

To be able to restore them, copy the file before a migration that removes or rounds
something, with `database.exec("VACUUM INTO 'before.db'")`. The target must not
exist, and the statement runs outside a transaction.

If rows written since then break the former schema, such as a NULL in a column
that was NOT NULL or a duplicate of a unique value, the migration is refused
and the file is unchanged. Correct the rows, then run it again. A `once` step that already ran does not
run again when you apply the same migration again: give it a new ID.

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
being stored as text. Typed assignments normalize a floating-point zero to
positive zero. Typed reads return the sign already stored by SQLite.
Dates use `YYYY-MM-DD`. An explicit `timestamp` stores
civil time. The `timestamp` shorthand and explicit `timestamptz` store UTC
instants. The codec preserves fractional seconds up to six digits in text.
The offset of an instant can have seconds, such as `+00:09:21`.

JSON document text keeps its original bytes. Use `'null'` for a JSON null and
`null` for SQL NULL. Lists keep null elements and store 64-bit integer elements
as decimal strings. The codec refuses unsupported declarations, including
custom types and single-precision floats, with the column and type in the error.

## Borrow a connection

Pass an already-open `DatabaseSync` to run SQLite in the caller's thread.
Use this mode for a small local tool, tests, or custom functions on the
connection. The caller opens and closes this handle.

Build the package, then run this example from within the workspace.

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
statements and PRAGMAs. One that ignores them (`SQLITE_IGNORE`) makes SQLite
report as done what it did not do: a transaction, or an `importCsv()`, can then
leave a part of its writes.
Two transactions on the same connection run one at a time, and nested
transactions use savepoints.

Use `orm.withPinnedConnection(async (pinned) => { ... })` to keep the connection for
several statements without a transaction. Each statement then commits by itself, so an
error in the callback undoes none of them. Opened from a `tx`, the callback belongs to
that transaction: its statements commit or roll back with it.

- In the callback, use `pinned`. The outer ORM would wait for the callback, so it is
  refused. Other work of this adapter waits for the end of the callback. While a stream
  or a transfer is open, that work is refused, as it always is.
- The callback must not wait for work that waits behind it, such as the promise of a read
  that another request started on the same adapter: neither would end.
- `close()` stops an open stream, whose reader then gets an error, and opens no other
  one. Then it waits for the end of the callback. A callback that never ends keeps the
  connection and `close()` waiting.
- Await each `transaction()` and `withPinnedConnection()` that a callback starts, in a
  `transaction()` too. When the callback ends before one of them, or when nothing waits
  for its promise, the outer call rejects. The writes of such a transaction are rolled
  back, although its callback can have begun. If it has already committed, the error says
  so. A pinned callback that has begun goes on. Its statements commit by themselves
  outside a transaction, and follow the transaction inside one. The outer call, the
  connection and `close()` wait for the end of what has begun.
- A call that the connection refuses at once, as while a stream is open, is an ordinary
  rejection of its own promise. Handle it in the callback.
- A handler on the promise, such as `.catch()`, counts as waiting. To keep all of the
  work or none of it, open a `transaction()` around it.
- Await each statement too. One that fails and that nobody awaits is an unhandled
  rejection, as with any promise.
- A setting that you change with raw SQL stays after the callback. Run `exportCsv()` and
  `importCsv()` inside a `pinned.transaction()`.

A read-write transaction on a writable connection obtains the SQLite writer
before entering its callback.
Set `lockTimeoutMs` to allow a bounded wait for another writer, or use
`readOnly: true` on the top-level transaction to enable SQLite's `query_only`
flag. Native SQL can change this flag inside the transaction. Isolation
requests use SQLite's serializable isolation.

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
element. As on PostgreSQL, a bound number is a key: on an array, write `literal(1)`
and not `param(1)`. Use `@>` with a bound JSONB value to test containment. Compare `->>`
with a text value, a text column or another `->>`. JSONB operators use SQLite's limit of
1,000 nested containers. The column can belong to the table that the query
reads, to a joined table, or to a named read.

The text that `->>` extracts can sort rows, and `count`, `min` and `max` can
read it. [Group rows by a JSON field](#group-rows-by-a-json-field) shows its use
as a key. As in PostgreSQL, a JSON number keeps its decimals in that text: `1` and
`1.0` are two values, and `'10'` sorts before `'9'`. A missing key and a JSON
null both give SQL NULL.

`distinctOn()` keeps the first row in each group after filtering. For an
ordinary joined, windowed, or grouped read, use declared source columns as
the distinct keys. A plain read can also use a projected alias of a root
column. Start the order with the distinct keys, and add a tie breaker when
the selected row must be predictable. Limit and offset apply to the selected
rows. On SQLite, joined, windowed or grouped `distinctOn()` reads rank the
complete qualifying input to produce a page of representatives.
Grouping by decimals requires a declared scale, and external writes must use
the adapter's canonical fixed-scale text. JSON, JSONB and lists cannot serve
as group keys.
For `distinctOn()` ordering, use supported integer, floating-point, Boolean,
UUID, BLOB, text, temporal or exact decimal values. A read can also order by
a supported window output or grouped aggregate.

```js
import { cast, createOrm, exprRef, literal, op, param, rowNumber, schema } from '@dbsp/core';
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
  const leaders = orm.select('employees')
    .columns([
      'id',
      op('->>', exprRef('details'), literal('label')).as('label'),
      rowNumber().partitionBy('department').orderBy('points').orderBy('id').as('position', { js: 'number' }),
    ])
    .where(op('@>', exprRef('details'), cast(param('{"active":true}'), 'jsonb')))
    .distinctOn('department')
    .orderBy('department').orderBy('points', 'desc').orderBy('id');
  const rows = await orm.withCte('leaders').as(leaders).query((from) =>
    from.select('leaders').columns(['id', 'label', 'position']),
  ).all();
  console.log(JSON.stringify(rows)); // [{"id":1,"label":"Ada","position":2}]
} finally {
  database.close();
}
```

## Group rows by a JSON field

To group rows by an extracted text, count its distinct values or use it in a
set operation, give it a name. `groupBy()` and `count(distinct(...))` take a
column, so put the extraction in a named read:

```js
import { count, createOrm, exprRef, literal, op, ref, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, profile jsonb_text);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, "customerId" INTEGER);
    INSERT INTO customers VALUES (1, '{"address":{"city":"Lyon"}}'), (2, '{"address":{"city":"Paris"}}');
    INSERT INTO orders VALUES (1, 1), (2, 1), (3, 2);
  `);
  const definition = schema({
    customers: { id: { type: 'integer', primaryKey: true }, profile: 'jsonb' },
    orders: { id: { type: 'integer', primaryKey: true }, customerId: ref('customers', { as: 'customer', inverse: 'orders' }) },
  });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const city = op('->>', op('->', exprRef('buyer.profile'), literal('address')), literal('city'));
  const rows = await orm.withCte('places')
    .as(orm.select('orders').join('customer', { as: 'buyer' }).columns([city.as('city')]))
    .query((from) => from.select('places').columns(['city', count().as('orders', { js: 'number' })]).groupBy(['city']).orderBy('city'))
    .all();
  console.log(JSON.stringify(rows)); // [{"city":"Lyon","orders":2},{"city":"Paris","orders":1}]
} finally {
  database.close();
}
```

To calculate with a number in a document, cast its text:
`fn('sum', cast(op('->>', exprRef('details'), literal('price')), 'numeric'))`.
The casts of a text go to `smallint`, `int`, `bigint`, `numeric` and `boolean`, in
a projection, a filter, a sort, an aggregate or the value of an `update`. A text
that is no value of the type stops the query, as on PostgreSQL: `'12.0'` is no
`int`, and an empty text is no number. SQL NULL stays NULL. `NaN`, an infinity
and the number forms that PostgreSQL 16 added, such as `'1_000'` and `'0x1F'`,
are refused here. A Boolean column does not take a calculated value in an `update`.

## Filter typed JSONB and lists

Use `boolFn('jsonb_exists', exprRef('details'), param('label'))` to test a
top-level key or a top-level string member. `jsonb_exists_any` and
`jsonb_exists_all` take a text list and skip its NULL members. For the dedicated
`jsonExists` condition, pass a string or a plain object whose
only own properties are `kind: 'param'` and `value` set to a string or `null`.
Both properties hold data directly.
`orm.select(...).where(...)` also accepts `param('label')` in an inline
`jsonExists` condition.
Compare two declared JSONB values with `eq` or `neq`. Use `cast(param(value), 'jsonb')`
for a bound document. Equality compares exact numbers and the final values
of object keys. Arrays preserve order and multiplicity. Plain `json` has no
document equality operator.

Computed functions such as `lower()` take the text from `->>` on a declared
JSONB column or a chain of `->` extractions from it. Supply a literal or
bound selector for each `->`. Use a literal key, a bound text key, or a
literal integer array index for `->>`. A NULL selector gives SQL NULL.

Use `rangeContains`, `rangeContainedBy` or `rangeOverlaps` for supported
list columns. Supply a bound list or a declared list expression of the same
element type. A matching cast can identify a bound value, including
`cast(param(null), 'text[]')` for a SQL NULL list. A NULL list gives SQL NULL,
and NULL elements never match. These list predicates and the JSONB key and
equality predicates scan stored JSON. Use them in reads and ordinary UPDATE
and DELETE filters.

Inside `EXISTS`, `IN` or a direct relation filter, SQLite resolves typed
operands from the inner table's declared columns. Use ordinary column
comparisons to link an inner row to its enclosing row.

```js
import { and, createOrm, exprRef, fn, inSubquery, literal, op, param, rangeContains, schema, subquery } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE documents (id INTEGER, details jsonb_text, tags list_text_text);
    INSERT INTO documents VALUES (1, '{"label":true,"child":{"name":"Draft"}}', '["draft"]'),
      (2, '{"label":true,"child":{"name":"Guide"}}', '["published","reference"]'),
      (3, '{}', '["published"]');
  `);
  const definition = schema({ documents: {
    id: 'integer', details: 'jsonb', tags: { type: 'text', dbType: 'text[]' },
  } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const labeled = subquery('documents').select('id')
    .where({ kind: 'jsonExists', field: 'details', key: { kind: 'param', value: 'label' } })
    .where(and(rangeContains('tags', param(['published']))));
  const child = op('->', exprRef('details'), literal('child'));
  const rows = await orm.select('documents')
    .columns(['id', fn('lower', op('->>', child, param('name'))).as('name')])
    .where(inSubquery('id', labeled))
    .all();
  console.log(JSON.stringify(rows)); // [{"id":2,"name":"guide"}]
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

## Search with FTS5

Use `fts5Match()` in the `WHERE` of a standalone typed read to filter through
an FTS5 table in `main`. In an ungrouped, non-aggregate read, `fts5Score()`
selects or sorts by SQLite's `bm25()` score. Bind an FTS5 query string and give
each helper the integer key that maps to the index's `rowid`. Choose a name
other than `rowid` for the FTS5 table.
A string key follows the same names as a `WHERE` field and must identify a
declared row in the read. A direct `ColumnRef` keeps the declared table and
column names, including any dots. Use a join alias and its column to choose
between joins that read the same table.
Sort the projected score in ascending order to put the best matches first.
The default score alias is `score`. A missing match gives a NULL score.
Score ordering requires a read without `DISTINCT` or `DISTINCT ON`. Use
`fts5Match()` and `fts5Score()` on SQLite in place of the ParadeDB search
helpers.

Create the external-content table, its maintenance triggers and its initial
index in the same transaction. The example creates the index from existing
documents and writes a new indexed document through the worker.

```js
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, fts5Match, fts5Score, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const directory = mkdtempSync(join(tmpdir(), 'dbsp-fts5-'));
const path = join(directory, 'documents.sqlite');
try {
  const setup = openSqliteDatabase(path);
  try {
    setup.exec(`
      BEGIN;
      CREATE TABLE documents (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      INSERT INTO documents VALUES (1, 'ridge trail'), (2, 'city lake');
      CREATE VIRTUAL TABLE documents_search USING fts5(body, content='documents', content_rowid='id');
      CREATE TRIGGER documents_insert AFTER INSERT ON documents BEGIN
        INSERT INTO documents_search(rowid, body) VALUES (new.id, new.body);
      END;
      CREATE TRIGGER documents_update AFTER UPDATE ON documents BEGIN
        INSERT INTO documents_search(documents_search, rowid, body) VALUES ('delete', old.id, old.body);
        INSERT INTO documents_search(rowid, body) VALUES (new.id, new.body);
      END;
      CREATE TRIGGER documents_delete AFTER DELETE ON documents BEGIN
        INSERT INTO documents_search(documents_search, rowid, body) VALUES ('delete', old.id, old.body);
      END;
      INSERT INTO documents_search(documents_search) VALUES ('rebuild');
      COMMIT;
    `);
  } finally {
    setup.close();
  }

  const adapter = createSqliteAdapter(path);
  try {
    const definition = schema({ documents: { id: { type: 'integer', primaryKey: true }, body: 'text' } });
    const orm = createOrm({ schema: definition, adapter });
    await orm.insert('documents').values({ id: 3, body: 'ridge trail trail' }).execute();
    const search = { table: 'documents_search', key: 'id', query: 'body : trail' };
    const page = await orm.select('documents')
      .columns(['id', 'body', fts5Score(search).as('score')])
      .where(fts5Match(search))
      .orderBy('score', 'asc')
      .orderBy('id')
      .paginate({ page: 1, perPage: 10 });
    console.log(JSON.stringify({ ids: page.data.map(({ id }) => id), total: page.pagination.total }));
  } finally {
    await adapter.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
```

The same query runs through a borrowed connection. Keep the triggers and
rebuild under application schema management. For a page and a total from the
same snapshot during concurrent writes, run the pagination inside a read
transaction.

## Search by vector distance

Install `sqlite-vec` for the platform running your application. Pass its
absolute library path to `createSqliteAdapter()` to load the library when the
worker opens the database. Supply the complete filename, since SQLite may append
a platform-specific suffix when looking up a library. The worker disables
extension loading before it runs application SQL. A borrowed `DatabaseSync`
uses the caller's setup. Create that connection with `allowExtension: true`,
load the library, then call
`enableLoadExtension(false)` before passing it to the adapter.

Declare an embedding as `{ type: 'json', dbType: 'vector(384)' }`. The width
can be 1 to 16,000. SQLite stores little-endian float32 values in a BLOB with a
class and width check. This declaration requires an ordinary SQLite table.
Schema generation, migrations and typed storage work without loading
sqlite-vec. Typed writes take dense numeric arrays of the declared length with
finite float32 values. Typed reads return number arrays, with `null` for SQL
`NULL`. Schema inference uses the existing JSON type. Supply finite float32
values when writing BLOBs through native SQL. Use `values()` for multiple
vectors supplied by the application.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, l2Distance, migrateSqlite } from '@dbsp/adapter-sqlite';
import { getLoadablePath } from 'sqlite-vec';

const adapter = createSqliteAdapter(':memory:', { extensions: [getLoadablePath()] });
try {
  const definition = schema({ documents: {
    id: { type: 'integer', primaryKey: true },
    embedding: { type: 'json', dbType: 'vector(2)' },
  } });
  await migrateSqlite(adapter, { schema: definition });
  const orm = createOrm({ schema: definition, adapter });
  await orm.insert('documents').values([
    { id: 1, embedding: [1, 0] },
    { id: 2, embedding: [1, 1] },
  ]).execute();
  const rows = await orm.select('documents')
    .columns(['id', l2Distance('embedding', [1, 0]).as('distance')])
    .orderBy('distance', 'asc')
    .orderBy('id')
    .limit(2)
    .all();
  console.log(JSON.stringify(rows)); // [{"id":1,"distance":0},{"id":2,"distance":1}]
} finally {
  await adapter.close();
}
```

| Helper | Score | Order by score |
| --- | --- | --- |
| `l2Distance()` | Euclidean distance | Ascending |
| `rawDistance()` | Cosine distance | Ascending |
| `cosineDistance()` | Cosine similarity | Descending |

Use the helpers to select scores in a standalone read without grouping or
aggregates. Sort by score in reads without `DISTINCT` or `DISTINCT ON`, and use
a declared scalar column as a cursor key. Sort by the projected alias to reuse
its score. The normal expression return type applies to the score alias. A
missing vector or an undefined cosine score returns SQL `NULL`. The cosine
norm calculation in float32 can underflow or overflow, which can make a native
cosine score undefined or change the ordering even when the score is finite.
`NULLS LAST` sorts missing and undefined scores after defined scores. SQLite
with sqlite-vec 0.1.9 rejects the PostgreSQL `innerProduct()` helper. Use native
SQL for `vec0` lifecycle and queries.

One exact L2 comparison on an AMD EPYC 9V74 host used the same deterministic
100,000 384-coordinate float32 vectors in both databases. It selected 20 rows
and broke ties by `id`. SQLite used a warm temporary file and an owned worker.
PostgreSQL used a warm temporary table and one local backend with parallel
query and JIT disabled. The timings are median typed query times over seven
runs after two warmups, including result decoding and SQLite worker transport.

| Node.js | SQLite 3.54.1 with sqlite-vec 0.1.9 | PostgreSQL 18.7 with pgvector 0.8.7 |
| --- | ---: | ---: |
| 24.22.3 | 131 ms | 101 ms |
| 26.15.1 | 160 ms | 93 ms |

Both plans scanned the rows and sorted the candidates. The 20 ordered IDs
matched exactly and the largest paired distance difference was `0.0000054`.
To reproduce the inputs, number rows from 1 to 100,000 and coordinates from
1 to 384, and use row 100,001 as the query vector.

```js
function coordinate(row, dimension) {
  const first = row * (dimension + 51) * 131 % 104729;
  const second = (row * row + dimension * dimension * 619) % 130363;
  return ((row * 65537 + dimension * 17 + first + second) % 8191 - 4095) / 4096;
}
```

## Page a read

Use `paginate()` when the caller needs the total. It reads the requested page
and counts the rows of the complete query in a second statement. Both statements
run their own query hooks. Use a transaction when both statements need the same
SQLite snapshot. `withCount: false` reads up to `perPage` rows and sets
`hasNextPage` when the page is full. A full last page can lead to an empty page.

Use `cursorPaginate()` for a feed or a deep page. Order by declared source columns
and finish with a unique tie breaker, such as a primary key. Use a qualified
column reference when a projection alias shadows the source. Resume on the
database that issued the cursor. A resumed window read compares the ordering
values after computing the full window. Types supported for cursor order include
integers, Booleans, finite floats, text, UUID, exact decimals and supported
temporal columns. Cursor keys add private columns to the SELECT. Use a narrower
projection when the result reaches SQLite's column limit.
SQLite evaluates the SQL projection for the extra row used to detect another
page. Only retained rows are decoded and passed to the hooks.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec('CREATE TABLE posts (id INTEGER PRIMARY KEY); INSERT INTO posts VALUES (1), (2), (3)');
  const definition = schema({ posts: { id: { type: 'integer', primaryKey: true } } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const posts = orm.select('posts').orderBy('id');

  const page = await posts.paginate({ page: 2, perPage: 1 });
  const first = await posts.cursorPaginate({ limit: 1 });
  const next = await posts.cursorPaginate({ limit: 1, cursor: first.nextCursor });
  console.log(JSON.stringify({ total: page.pagination.total, page: page.data, next: next.data }));
  // {"total":3,"page":[{"id":2}],"next":[{"id":2}]}
} finally {
  database.close();
}
```

## Include related records

Use `.include()` to put related records under their public relation keys.
An absent to-one relation is `null`, and an empty collection is `[]`. For a
JSON include, SQLite reads the selected roots and their related records in a
single statement. Each parent gets its own target default filter, order and
limit. Root `first()`, `limit()`, `offset()` and pagination
select roots. The generated schema adds an index on an ordinary foreign key
such as `employees.departmentId`. Declare a composite index if a query also
needs to satisfy frequent child filtering and ordering from that index.

For a flat NQL include, `| limit employees 1` selects at most one related row
per department. SQLite uses the declared primary key to join the selected
rows, and preserves a parent with null child fields when no row matches.
The outer `| order by` orders the returned rows.

```js
import { createOrm, eq, ref, schema } from '@dbsp/core';
import { createSqliteAdapter, generateDDL, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  const definition = schema({
    departments: { id: { type: 'integer', primaryKey: true } },
    employees: {
      id: { type: 'integer', primaryKey: true },
      departmentId: ref('departments', { inverse: 'employees' }),
      name: 'text',
      active: 'boolean',
    },
  }, undefined, { defaultFilters: { employees: eq('active', true) } });
  for (const statement of generateDDL(definition.model)) database.exec(statement);
  database.exec(`
    INSERT INTO departments VALUES (1), (2);
    INSERT INTO employees VALUES (1, 1, 'Ada', 1), (2, 1, 'Bea', 1), (3, 1, 'Cid', 0);
  `);
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.select('departments').orderBy('id')
    .include('employees', {
      select: { type: 'fields', fields: ['name'] },
      orderBy: [{ field: 'id', direction: 'desc' }],
      limit: 1,
    })
    .all();
  console.log(JSON.stringify(rows)); // [{"id":1,"employees":[{"name":"Bea"}]},{"id":2,"employees":[]}]
  const flat = await orm.nql`departments | select id, employees.* | limit employees 1 | order by id`.all();
  console.log(JSON.stringify(flat.map(row => [row.id, row['employees.name']]))); // [[1,"Ada"],[2,null]]
} finally {
  database.close();
}
```

A read with `distinct()` compares the related rows of a JSON include too: two
roots are one row when their lists are equal. Two spellings of one JSON document
are different texts on SQLite. An include that holds a document therefore needs the
relation key in `.columns([...])`, such as `id` for the employees of a department.
With `distinctOn()`, the include belongs to the row that is kept. The last read of
`withCte()` can include the relations of a table that it reads.

An explicit to-one `join: 'left'` or `join: 'inner'` controls root visibility.
An authored `where` on that JOIN filters the root result. A target default
filter stays in the JOIN condition. A to-one `lateral` hint with equivalent
output uses a LEFT JOIN and preserves the root even when the target is hidden.
With a zero limit SQLite joins an empty row source and returns a null relation
for each root. `.dump().plan` reports the executed strategy.

Streaming yields typed transport rows. JSON includes use an array under the
`*_json` key for a to-one as well as a collection. JOINs yield dotted field
names and a presence column. Each JSON include value must fit in one SQLite
JSON string and one JavaScript string. SQLite's `MAX_LENGTH` is 1,000,000,000
bytes, and Node's `MAX_STRING_LENGTH` is 536,870,888 UTF-16 code units in the
supported builds. A stream still reads the complete include value for each
root, so limit large collections per parent. SQLite's JSON parser allows up
to 1,000 nesting levels. Stored documents travel as text and retain their
own validation and depth limits when decoded. SQLite can reach its separate
SQL expression depth limit before a deeply nested include reaches the JSON
limit. Split a read across relation levels if SQLite reports that the expression
tree is too large.

## Compare and order exact decimals

Use `.as('total', { js: 'number' })` to request a number for a named bigint or
decimal output. The adapter refuses values that conversion would change.

Use ordinary values or `param()` to compare declared decimals in a read.
The same decimal `WHERE` predicates work in ordinary UPDATE and DELETE and
in supported source reads inside a write. Assignment uses the target scale
independently from the comparison bound.
Pass strings for values beyond JavaScript number precision. Equality,
inequality, ordering and inclusive `BETWEEN` compare the numeric values.
Fixed-scale equality can use a declared index. Decimal range predicates and
numeric sort keys use expressions over the stored text. Without another
indexable filter, a full decimal range count or numeric sort scans the input.
Ordering by a selected decimal window, scalar or calculated result materializes the
selected rows so SQLite computes each result once before sorting and pagination.
This holds when the sort names the projected result by its alias, in the read that
calculates. A calculation written again in `orderBy()`, or a later read that sorts
the decimals of a named read, can be calculated again for the sort.
Use `inArray()` with a fixed-scale decimal column. For a nullable decimal
use `isNull()` or `isNotNull()`.

```js
import { createOrm, gt, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE prices (id INTEGER, amount decimal_text(5,2));
    INSERT INTO prices VALUES (1, '2.00'), (2, '10.00'), (3, '10.01');
  `);
  const definition = schema({ prices: {
    id: 'integer', amount: { type: 'decimal', dbType: 'numeric(5,2)' },
  } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.select('prices').where(gt('amount', '2.001'))
    .orderBy('amount', 'desc').all();
  console.log(rows); // [{ id: 3, amount: '10.01' }, { id: 2, amount: '10.00' }]
} finally {
  database.close();
}
```

Use `existsSubquery()` for presence and `inSubquery()` for membership in `WHERE`.
You can nest up to three subquery levels. Select one declared column for membership
and keep ordering and pagination out of its body. A NULL in the body can make
negated membership unknown for a row with no match. Build issued bodies from
the same ORM.

## Read a scalar subquery

Use `.asExpr()` to project one field from a declared table or a closed named read.
An empty result gives `null`, and two or more rows raise error `21000`. For a
lookup that intentionally selects the first match, specify an order and use
`.limit(1)`. To return all matching rows, use a separate query. A scalar
projection can also supply an output of a named INSERT or UPSERT source.
Use `eq` or `gt` to compare a scalar in a read's root `WHERE`. The body can
select one field explicitly or use a wildcard on a closed named read with one
output. Pagination uses nonnegative integer literals. Use a typed named read
to apply a decimal predicate to its output.

```js
import { createOrm, eq, outerRef, schema, subquery } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE departments (id INTEGER PRIMARY KEY);
    CREATE TABLE employees (id INTEGER PRIMARY KEY, department INTEGER, name TEXT);
    INSERT INTO departments VALUES (1), (2);
    INSERT INTO employees VALUES (1, 1, 'Bea');
  `);
  const definition = schema({
    departments: { id: 'integer' },
    employees: { id: 'integer', department: 'integer', name: 'text' },
  });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const name = subquery('employees').select('name')
    .where(eq('department', outerRef('id'))).asExpr('employee');
  const rows = await orm.select('departments').columns(['id', name]).orderBy('id').all();
  console.log(rows); // [{ id: 1, employee: 'Bea' }, { id: 2, employee: null }]
} finally {
  database.close();
}
```

## Group rows and compute aggregates

Use `groupBy()` with named columns and `count`, `sum`, `avg`, `min` or
`max`. You can group or aggregate columns from a flat join. A projected
column outside an aggregate must appear in `groupBy()`. List the grouped
outputs in `.columns(...)`. Grouping and aggregate
`DISTINCT` accept integers, booleans, binary text, enums, UUIDs, dates, times,
timestamps and canonical fixed-scale decimals. Two timestamps with a time zone are
one group when they are the same instant. NULL is one group. A value that you write with
raw SQL must already be in the stored representation: the adapter compares dates, times,
timestamps and UUIDs as text. It encodes the values that you give to a typed write. A
computed SQL default can leave another form, and the grouping then stops with an error.

`sum` and `avg` accept integers and decimals. `min` and `max` also accept
binary text and SQL `date`. Date extrema decode to JavaScript `Date` using
the runtime's local time zone. Counts are bigint by default. Decimal
aggregates, integer averages and sums of bigint columns return decimal text
by default. A decimal sum keeps the greatest input scale. An average uses
PostgreSQL's numeric rounding and display scale. Equal decimal extrema may
return either stored spelling.

Use `having()` with a typed aggregate alias or a direct aggregate expression.
Use safe JavaScript integers as numeric literals. Bind a bigint or integer
text for exact thresholds beyond that range.
`HAVING` accepts a finite decimal value compared with `SUM` of a declared
decimal column, or with an expression that calculates. Use a typed named read to
apply a decimal predicate to other aggregate outputs.
`filter()` restricts the rows an aggregate reads. `fn()` supports count, sum, avg,
min and max, and `fn('count', star())` counts rows.
Their input can be a declared column, a [calculation](#calculate-with-numbers), a
CASE, a COALESCE or a NULLIF. In return, an aggregate can be an operand of these
expressions, also in the condition of a CASE. So
`fn('coalesce', sum('units'), literal(0))` is a total without NULL. With integers,
`op('/', sum('units'), count())` is a whole quotient: use `avg('units')` for the mean.
Both forms work in `having()` too. An aggregate cannot contain another aggregate, and sums and
averages of double precision numbers are refused.
For a filtered aggregate in a `DISTINCT` projection, order by its projected alias.

Use `fn('json_build_array', ...)`, `fn('json_build_object', ...)` and their
`jsonb_` forms with typed values and text object keys. An ordinary text value
stays a JSON string. Cast bound nested documents to `jsonb` for JSONB
constructors and aggregates. Plain JSON assembly accepts nested documents
cast to `json` or `jsonb`. Use `json_agg`, `jsonb_agg`, `json_object_agg` and
`jsonb_object_agg` for row assembly. These aggregates support `filter()` and
`aggOrderBy()` on declared columns. Use ordinary reads to order a JSON
aggregate by a decimal. They return SQL NULL on zero input rows
and refuse an included NULL object key. Plain JSON can retain repeated members.
A JSONB object retains the final input for each key. Use a total aggregate
order when the duplicate winner matters. Aggregate `DISTINCT` and aggregates
inside constructors remain unavailable.
Use `.as()` to give an assembled value a stable column name in a named read,
a compound query or the metadata of the emitted SQLite statement.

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

## Rank rows and calculate windows

Project `rowNumber()`, `rank()`, `denseRank()`, `lag()`, `lead()` and the window
aggregates with `.as('name')`. A wildcard can accompany a window, and a live
column with the same output name raises a duplicate-output error.
Window arguments, partitions and sort keys name declared columns. Qualify an
output name containing a dot with its CTE name inside a window. Partition keys
may use canonical fixed-scale decimals.
Choose a different partition key for JSON documents, lists and decimals without
a declared scale. Use `.orderBy()` with row numbers and neighbours, with a tie
breaker when individual positions matter. Rank and dense rank keep tied rows
as peers. With no window order, each partition has one peer group. SQLite uses
PostgreSQL's default NULL order. Text order follows SQLite's binary collation
on generated tables.

`wCount()` counts rows and `wCount(column)` counts non-NULL input. Ranking and
counts return bigint by default. `wSum()` and `wAvg()` accept integer and
decimal columns. A decimal sum, bigint sum or average returns exact decimal
text by default.
With a window order, a running aggregate includes the current row's peers.
Without it, the frame is the whole partition. `wMin()` and `wMax()` accept
integer, finite double, binary text, date, time and timestamp columns. `lag()`
and `lead()` read a single previous or following value of the declared type,
with NULL at the edge. Bigint and exact decimal window outputs accept the
existing numeric read options in `.as()`. Other results use the declared
conversion.

Order by a decimal window output in the selecting read. Use a named CTE to
filter a window output. Run locking reads separately from windows.

```js
import { createOrm, eq, rank, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE employees (id INTEGER, team TEXT, units INTEGER);
    INSERT INTO employees VALUES (1, 'sales', 7), (2, 'sales', 7), (3, 'sales', 5);
  `);
  const definition = schema({ employees: { id: 'integer', team: 'text', units: 'integer' } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const ranked = orm.select('employees').columns([
    'id', rank().partitionBy('team').orderBy('units', 'desc').as('position', { js: 'number' }),
  ]);
  const leaders = await orm.withCte('ranked').as(ranked).query((from) => from.select('ranked')
    .columns(['id', 'position']).where(eq('position', 1)).orderBy('id')).all();
  console.log(JSON.stringify(leaders)); // [{"id":1,"position":1},{"id":2,"position":1}]
} finally {
  database.close();
}
```

## Compute labels and integer values

Use `caseWhen()` in a projection, filter or sort. CASE uses the first
matching WHEN. Use `coalesce()` or `fn('coalesce', …)` for the first non-NULL
input, and `fn('nullif', a, b)` for NULL when two inputs compare equal. Their
values can be numbers, text, Booleans, UUIDs, dates, times or timestamps of one
type, with NULL allowed. Integers, decimals and double precision values can be
mixed. As in PostgreSQL, the result of CASE and COALESCE has the widest of their
types. NULLIF compares in the widest type and returns its first input: two
integers of different widths leave it its own type, and any other mix gives the
widest type. CASE and COALESCE can also choose between JSONB documents, as in
`fn('coalesce', exprRef('details'), cast(param('{}'), 'jsonb'))`. Lists, plain
`json` documents, bytes and enums are refused, and so is NULLIF on a document.

A bound value takes its type from the other values, so give each expression at
least one column or SQL literal. Pass a JavaScript number next to double precision
values, and a boolean next to Booleans. A quoted literal, such as
`literal('2024-01-31')`, also takes the type of the other values when they are
text, integers, decimals, UUIDs, dates, times or timestamps. Next to double precision values
or Booleans it is refused: write `literal(1.5)` or `literal(true)`. An integer
literal keeps its own width. Use CASE to read a comparison as a Boolean output. A `->>`
extraction from a declared JSONB column can supply a text input, and a `->`
extraction a document.
For a DISTINCT read with a computed sort, sort the selected
rows in your application before applying pagination. For DISTINCT ON, sort
the candidate rows first, keep the first row in each group, then paginate.
`fn('lower', text)` and `fn('upper', text)` fold ASCII letters on SQLite.
PostgreSQL's `C` collation gives the same folding, and other collations may differ.

Use computed predicates in the outer query or in a membership or presence
subquery over a declared table. Compute from columns of the inner table
and use ordinary column comparisons to correlate with the outer query.
Ordinary UPDATE and DELETE accept those computed filters.
`cast(count(), 'int')` returns a JavaScript number for each explicit or
implicit group.

```js
import { caseWhen, createOrm, eq, exprRef, fn, literal, op, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec("CREATE TABLE employees (id INTEGER, team TEXT, starting INTEGER, ending INTEGER); INSERT INTO employees VALUES (1, 'Prospects', 2, 5), (2, 'support', 3, 3)");
  const definition = schema({
    employees: { id: 'integer', team: 'text', starting: 'integer', ending: 'integer' },
  });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  await orm.update('employees').set({ team: 'sales' })
    .where(fn('lower', exprRef('team')).eq('prospects')).execute();
  const span = op('*', op('-', exprRef('ending'), exprRef('starting')), 2);
  const label = caseWhen(eq('team', 'sales'), fn('lower', literal('CLIENT'))).else(literal('internal'));
  const rows = await orm.select('employees')
    .columns(['id', label.as('label'), span.as('span')])
    .where(span.gt(1))
    .orderBy('span', 'desc')
    .all();
  console.log(JSON.stringify(rows)); // [{"id":1,"label":"client","span":6}]
} finally {
  database.close();
}
```

## Calculate with numbers

Give `+`, `-`, `*`, `/` and `%` two numbers, as in `op('/', a, b)`.
`fn('mod', value, divisor)` is the same as `%`.

| Operands | Result |
| --- | --- |
| Integers | The wider integer type. `/` drops the fraction, and `%` takes the sign of the dividend |
| A decimal with an integer or a decimal | Exact decimal. A quotient has the number of digits PostgreSQL gives it |
| A double precision number with any number | Double precision. `%` is refused |

A result outside its type raises `smallint out of range`, `integer out of range`,
`bigint out of range` or `value out of range`, also in an intermediate step. A
zero divisor raises `division by zero`. Divide by `fn('nullif', divisor, literal(0))`
to get NULL instead. NULL passes through every operation. A failed operation
leaves the statement's writes unapplied. A calculation can give a negative zero, as
in PostgreSQL. A stored double precision value has no negative zero on SQLite, so an
UPDATE stores `0`, which is equal to it.

To total a calculation, give it to an aggregate, as in
`fn('sum', op('*', exprRef('price'), exprRef('units')))`. See
[Group rows and compute aggregates](#group-rows-and-compute-aggregates).
Checked arithmetic cannot seek a handcrafted index on its expression, so
rewrite `units + 1 = $1` as `units = $1` with an adjusted binding only when
every evaluated addition and the adjusted bound are guaranteed to fit int32.

```js
import { avg, count, createOrm, exprRef, fn, literal, op, schema, sum } from '@dbsp/core';
import { createSqliteAdapter, migrateSqlite } from '@dbsp/adapter-sqlite';

const definition = schema({ sales: {
  id: { type: 'integer', primaryKey: true }, price: 'decimal', units: 'integer',
} });
const adapter = createSqliteAdapter(':memory:');
try {
  await migrateSqlite(adapter, { schema: definition });
  const orm = createOrm({ schema: definition, adapter });
  await orm.insert('sales').values([
    { id: 1, price: '10.50', units: 3 }, { id: 2, price: '4.00', units: 0 },
  ]).execute();
  const total = op('*', exprRef('price'), exprRef('units'));
  const share = op('/', exprRef('price'), fn('nullif', exprRef('units'), literal(0)));
  const lines = orm.select('sales').columns(['id', total.as('total'), share.as('share')]).orderBy('id');
  console.log(JSON.stringify(await lines.all()));
  // [{"id":1,"total":"31.50","share":"3.5000000000000000"},{"id":2,"total":"0.00","share":null}]
  const [sums] = await orm.select('sales')
    .columns([fn('sum', total).as('total'), op('/', sum('units'), count()).as('quotient', { js: 'number' }),
      avg('units').as('mean', { js: 'number' })]).all();
  console.log(JSON.stringify(sums)); // {"total":"31.50","quotient":1,"mean":1.5}
} finally {
  await adapter.close();
}
```

To calculate without a table, use `orm.selectExpression()`:
`await orm.selectExpression(op('+', literal(1), literal(2)).as('sum')).execute()` gives
`[{ sum: 3 }]`. Give a bound value its type with `cast(param(5), 'int')`, and name a cast
with `.as()`. NULL and text need no cast, and neither does a value beside a typed one, as
in `op('/', literal(1.5), param(2))`.

A cast goes to the same type or to a wider number type. To `float8`, it can round, as on
PostgreSQL. It takes the JavaScript values that an assignment takes: `param(true)` for a
Boolean and `param(1.5)` for a `float8`, and not `'true'` or `'1.5'`. A text for
`timestamptz` must have its offset. `time` and `timestamp` leave an offset out. Use casts
in a projection, a sort, an assignment or a filter. A filter on a column does not take a
cast of a bound value: compare with the value itself. Select a scalar subquery directly, with a name:
`subquery('employees').count().asExpr('n')`.

## Compare rows with an aggregate scalar

Use a single `count`, `sum`, `avg`, `min` or `max` over the scalar's own table.
Project it with `.asExpr()` or compare a column directly to the scalar in
`WHERE` or an `existsSubquery()` body. Keep grouping, `HAVING` and pagination
out of the scalar body. Project an independent scalar when the enclosing read
aggregates its rows. Count returns `0n` for an empty match. Order by the
projected alias to sort on a count.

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

## Read typed named sources

Use `withCte()` to name one or more ordinary, grouped or ranked reads and typed
input sources. List the output columns in SELECT producers and ranked receivers.
A receiver without `distinctOn()` can read all columns of a closed binding.
An earlier binding can supply an INNER or LEFT
JOIN in a producer or receiver. An unqualified name in `.columns([...])` is a
column of the table in `.select()`. Qualify the columns of joined ranges. A
receiver that reads a table can include its relations. A producer cannot: NQL
accepts an include there with `| flat`.
Use a separate statement for a locking read.
Choose another output name for `true` or `false` in any casing. SQLite renames
these labels when building a named relation. This applies to typed batch
sources and to the anchor and step of a recursive read.

`fromUnnest()` binds equal-length arrays with a declared scalar element type
for each column. Empty typed arrays yield an empty source. `withIndex('position')`
adds a column that numbers the rows from zero, read as a bigint.
The `materialized` option passes through to SQLite as `MATERIALIZED` or
`NOT MATERIALIZED` on the named source.

```js
import { createOrm, eq, exprRef, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO employees VALUES (1, 'Ada'), (2, 'Bea');`);
  const definition = schema({ employees: { id: { type: 'integer', primaryKey: true }, name: 'text' } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm
    .withCte('selected', { materialized: true })
    .fromUnnest({ id: [2], priority: [4] }, { id: 'int4', priority: 'int4' })
    .withCte('labeled', { materialized: false })
    .as((db) => db.select('employees')
      .join('selected', { as: 's', on: eq('employees.id', exprRef('s.id')) })
      .columns([exprRef('employees.id').as('id'), 'name', exprRef('s.priority').as('priority')]))
    .query((db) => db.select('labeled').orderBy('id')).all();
  console.log(JSON.stringify(rows)); // [{"id":2,"name":"Bea","priority":4}]
} finally {
  database.close();
}
```

## Walk a hierarchy

Use `orm.recursive()` with a named anchor and a step that reads the binding
once in its `FROM` or through an INNER JOIN. Select matching named columns in
both arms. To limit depth, seed an integer depth in the anchor, advance it in
the step and pass a nonnegative signed 32-bit `maxDepth`. The guard compares
the depth column from the recursive range. Order the final read where result
order matters.

`unionAll: false` deduplicates complete CTE rows using the same equality rules
as `union()`. A node reached at two depths has two distinct rows. Apply
grouping, DISTINCT, ordering and pagination to the receiver when they concern
the completed walk. Use a separate typed read for includes.

```js
import { createOrm, eq, exprRef, literal, op, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`CREATE TABLE categories (id INTEGER PRIMARY KEY, parent INTEGER);
    INSERT INTO categories VALUES (1, NULL), (2, 1), (3, 1), (4, 2);`);
  const definition = schema({ categories: {
    id: { type: 'integer', primaryKey: true },
    parent: { type: 'integer', nullable: true },
  } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.recursive('tree', {
    base: orm.select('categories').where(eq('id', 1)).columns(['id', literal(0).as('depth')]),
    step: orm.select('categories').join('tree', {
      as: 'previous', on: eq('categories.parent', exprRef('previous.id')),
    }).columns([exprRef('categories.id').as('id'), op('+', exprRef('previous.depth'), literal(1)).as('depth')]),
    maxDepth: 1,
  }).columns(['id', 'depth']).orderBy('depth').orderBy('id').all();
  console.log(JSON.stringify(rows)); // [{"id":1,"depth":0},{"id":2,"depth":1},{"id":3,"depth":1}]
} finally {
  database.close();
}
```

## Include a hierarchy

Use a recursive `.include()` on a declared self-reference to read an ancestor
chain or a descendant tree in one statement. The parent and referenced keys
must be matching signed integers, UUIDs or binary text. Both columns of a UUID
hierarchy must hold lowercase UUIDs, also in a file that existed before you used this
adapter: another spelling of a key ends its branch. The traversal honors default
filters and the relation's depth bound. Use `maxDepth` to set the bound on a
call. Use `.all()` or `.first()` to read the hydrated result, and fetch a
sibling JOIN include in a separate typed read.

```js
import { createOrm, eq, ref, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`CREATE TABLE categories (id INTEGER PRIMARY KEY, "parentId" INTEGER);
    INSERT INTO categories VALUES (1, NULL), (2, 1), (3, 1), (4, 2);`);
  const definition = schema({ categories: {
    id: { type: 'integer', primaryKey: true },
    parentId: ref('categories', { nullable: true, roles: { parent: 'parent', children: 'children' } }),
  } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.select('categories').columns(['id']).where(eq('id', 1))
    .include('children', {
      recursive: true, direction: 'descendants', maxDepth: 1, flat: true, omitSelf: true,
      select: { type: 'fields', fields: ['id'] },
    }).all();
  console.log(JSON.stringify(rows)); // [{"id":1,"children":[{"id":2,"depth":1},{"id":3,"depth":1}]}]
} finally {
  database.close();
}
```

## Combine reads

Combine reads issued in the same ORM scope, including the same transaction
or savepoint. Each arm selects named outputs with matching positional storage
and numeric read options. The result takes its names from the first arm.
An arm can use `distinct()` for its own rows. In NQL, an arm can read a relation
with `| flat`. An include that returns nested rows needs a separate read.

`unionAll()` keeps every row. `union()` keeps one copy of each row.
`intersect()` keeps distinct rows present on both sides. `except()` keeps
distinct rows present only on the left. `intersectAll()` keeps the smaller
of the two counts for a row. `exceptAll()` subtracts its right count from
its left count. SQL NULLs match each other during row comparison. Comparing
rows uses integers, booleans, binary text, enums, UUIDs, dates, times, timestamps
and canonical fixed-scale decimals.
Use `unionAll()` to combine other supported projected types, including JSON.
`intersectAll()` and `exceptAll()` need three additional internal positions
within the SQLite build's result-column limit. Nesting these operations also
uses SQLite's native query-depth budget.

Use `.orderBy()` with a visible first-arm name, and `.limit()` or `.offset()`
on the whole compound. When sorting or when SQLite needs a derived projection,
use well-formed output names without NUL that differ after SQLite folds case.
A nested compound keeps its own tail. A `unionAll()` arm with `distinctOn()`
can apply its own ordering and pagination to its representatives. List the
outputs of each ranked arm. Use a separate read for a lock, or to order and
page an arm without `distinctOn()`. Compound sorts, other read
sorts and scalar comparisons accept Boolean, canonical UUID and BLOB values.
BLOBs compare their bytes in unsigned order. Use binary collations for
compound equality, compound sort keys and inclusive `BETWEEN`.
Supply both `BETWEEN` bounds. Compound ordering compares declared decimals
by their numeric values. `.first()` limits the native statement when it can,
and gives after-query hooks the full result when such hooks apply.

```js
import { createOrm, eq, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`
    CREATE TABLE employees (name TEXT, team TEXT);
    INSERT INTO employees VALUES ('Ada', 'sales'), ('Ada', 'ops'), ('Bo', 'ops');
  `);
  const definition = schema({ employees: { name: 'text', team: 'text' } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const names = orm.select('employees').columns(['name']);
  const rows = await names.where(eq('team', 'sales'))
    .unionAll(names.where(eq('team', 'ops'))).orderBy('name').limit(3).all();
  console.log(rows.map(({ name }) => name)); // ['Ada', 'Ada', 'Bo']
} finally {
  database.close();
}
```

## Write rows

Use the insert, update, delete and upsert builders with scalar assignments.
Ask for declared columns with `.returning(...)`. For a write with `RETURNING`,
`.affectedRows()` counts the returned rows. Without `RETURNING`, it counts
native changes, summed across the statements of a mixed-field insert. A
mixed-field insert with `RETURNING` yields rows in input order. Other writes
use SQLite's native return order. If the adapter cannot decode returned values,
it rolls back the write.
Counted writes run in a statement savepoint on the connection that executes
them. A one-row `.values()` insert without `RETURNING` uses SQLite's native
statement rollback behavior. In a borrowed schema, an AFTER INSERT trigger
that raises `FAIL` can leave that row stored.

The NQL tag supports inserts, updates, deletes and upserts. End a write with
`| select` to return named columns. An ordered program runs in one transaction.
Add `| bind name` to make the selected columns available to later statements.
A final `WITH` or set read can use those bindings. To copy rows with `INSERT`
or `UPSERT` from a binding, name the source columns as they appear in the
destination. Omitted columns use the destination's defaults.

A read binding followed by a single write can run as one SQL statement. On
SQLite and PostgreSQL an `afterMutation` hook that throws after that statement
commits rejects the NQL call with the write already stored. When the NQL program
owns a transaction or runs inside a transaction, a hook error that propagates
out of the transaction rolls it back.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, migrateSqlite } from '@dbsp/adapter-sqlite';

const definition = schema({
  employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
  archive: { written: { type: 'integer', primaryKey: true }, name: 'text' },
});
const adapter = createSqliteAdapter(':memory:');
try {
  await migrateSqlite(adapter, { schema: definition });
  const orm = createOrm({ schema: definition, adapter });
  const name = 'Ada';
  const rows = await orm.nql`
    insert into employees set id = ${1}, name = ${name} | select id as written, name | bind created
    insert into archive from created | select written, name
  `.all();
  console.log(rows); // [{ written: 1, name: 'Ada' }]
} finally {
  await adapter.close();
}
```

A read binding retains the relation key when its projection includes that
key. In the program's final plain read, select a related scalar field, use
`relation.*` for a nested to-one result, or select a recursive text field
such as `allReports.name`. For a filtered target, use a nested to-one include
and project the field in the application.

Give each binding and `WITH` query in the program a different name from the
declared tables those relations read. SQLite compares the names without
regard to ASCII letter case. For a read inside a `WITH`, a set operation,
a binding that a later statement consumes, or a write source or predicate,
read the relation in the final statement or in a separate call.

```js
import { createOrm, ref, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec(`CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE employees (id INTEGER PRIMARY KEY, departmentId INTEGER);
    INSERT INTO departments VALUES (1, 'Sales');
    INSERT INTO employees VALUES (1, 1);`);
  const definition = schema({
    departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
    employees: { id: { type: 'integer', primaryKey: true }, departmentId: ref('departments') },
  });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const rows = await orm.nql`
    employees | select id, departmentId | bind staff
    staff | select id, department.name
  `.all();
  console.log(rows); // [{ id: 1, 'department.name': 'Sales' }]
} finally {
  database.close();
}
```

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

Omitted fields use the live database defaults, including its rules for
evaluating time defaults. Each database allocates and rolls back generated
identities according to its own rules. Omit a generated key to allocate it in
SQLite. For ordinary columns, a present `null` or `undefined` binds SQL NULL
and follows the live constraint policy. A multi-row INSERT with the
same fields uses one statement. A mixed-field INSERT uses ordered statements in
one atomic write and one worker request. Its `.dump()` exposes those statements
with the parameters in order. A table's `ON CONFLICT ROLLBACK` policy can end
the surrounding transaction. For an immediate foreign key within a mixed
insert, put the parent first or specify the same fields in every row.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, migrateSqlite } from '@dbsp/adapter-sqlite';

const definition = schema({ products: {
  id: { type: 'integer', primaryKey: true },
  name: 'text',
  note: { type: 'text', nullable: true, default: 'New' },
} });
const adapter = createSqliteAdapter(':memory:');
try {
  await migrateSqlite(adapter, { schema: definition });
  const orm = createOrm({ schema: definition, adapter });
  const rows = await orm.insert('products').values([
    { id: 2, name: 'Pear' },
    { id: 1, name: 'Apple', note: null },
  ]).returning(['id', 'name', 'note']).execute();
  console.log(JSON.stringify(rows)); // [{"id":2,"name":"Pear","note":"New"},{"id":1,"name":"Apple","note":null}]
} finally {
  await adapter.close();
}
```

Upsert takes the columns of a declared primary or complete unique key. Use the
same fields in each upsert row. For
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

### Compute update values

An ordinary UPDATE accepts [CASE, COALESCE and NULLIF](#compute-labels-and-integer-values)
and [calculations](#calculate-with-numbers) for a number, text, UUID, date, time
or timestamp column. Each assignment reads the row before the
update. A declared decimal destination applies its precision and scale after the
expression is evaluated. Each integer operation checks its own bounds. An integer
column takes an integer expression, a decimal column takes an integer or decimal
expression, and a double precision column takes any number.
Use `ref('column')` to copy a declared column into a compatible destination.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, migrateSqlite } from '@dbsp/adapter-sqlite';

const definition = schema({ products: {
  id: { type: 'integer', primaryKey: true },
  price: 'decimal', stock: 'integer', label: 'text',
} });
const adapter = createSqliteAdapter(':memory:');
try {
  await migrateSqlite(adapter, { schema: definition });
  const orm = createOrm({ schema: definition, adapter });
  await orm.insert('products').values({ id: 1, price: '1.2500', stock: 4, label: 'ada' }).execute();
  const rows = await orm.nql`
    update products set price = price * 1.10, stock = stock + 1, label = upper(label)
    where id = 1 | select id, price, stock, label
  `.all();
  console.log(JSON.stringify(rows)); // [{"id":1,"price":"1.375000","stock":5,"label":"ADA"}]
} finally {
  await adapter.close();
}
```

### Write a batch

Pass a typed `batchValues()` ref to `.insert().from()` or `.upsert().from()`.
The adapter sends the rows in one JSON parameter, so the number of row binds
stays constant as the batch grows. The serialized rows must fit in Node and
SQLite. Give every batch column the same nonzero number of values for a write.
For `orm.from(batch)` reads, shorter columns are padded with SQL NULL. Use
`ordinality: true` and order by `ord` to read rows in input order.
Use the declared spelling of each batch column and range alias in the query.

```js
import { batchValues, createOrm, eq, schema } from '@dbsp/core';
import { createSqliteAdapter, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const database = openSqliteDatabase();
try {
  database.exec('CREATE TABLE employees (id INT PRIMARY KEY, label TEXT NOT NULL)');
  const definition = schema({ employees: {
    id: { type: 'integer', primaryKey: true },
    label: 'text',
  } });
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  const incoming = batchValues([[1, 2], ['Ada', 'Bea']], ['id', 'label'], ['integer', 'text']);
  await orm.insert('employees').from(incoming).execute();
  await orm.update('employees')
    .batchSet('id', [{ id: 1, label: 'A. Lovelace' }, { id: 2, label: 'B. Jones' }])
    .where(eq('id', 1)).execute();
  console.log(await orm.select('employees').orderBy('id').all());
} finally {
  database.close();
}
```

A typed `withCte().fromUnnest()` or an explicitly projected
`withCte().as(select)` can supply a named insert or upsert. For `doUpdate()`,
select the conflict columns and supply
one proposal per non-null conflict key. SQLite checks the proposals after the
source `where()` and refuses repeated keys even when PostgreSQL would leave
both proposed updates out because of the conflict predicate. `doNothing()`
can omit the conflict columns. Named sources can also assign 16- or 32-bit
integers to double precision, dates to timestamps without a time zone at
midnight, and portable JSON documents to JSONB.

`batchSet()` accepts plain row values and distinct non-null match keys. A
fixed-scale decimal match compares the exact bound value. For `numeric(5,2)`,
`'2.000'` matches `'2.00'` and `'1.004'` matches no stored value. Use a scalar
with supported equality to match rows with unscaled decimals. Scalar `.set()` and `.where()` apply
to the target rows. For a large scalar filter on `.update()` or `.delete()`, use
`any()` or `inArray()`. The optional `duplicateMatchCheck` is a PostgreSQL
operation. A SQLite statement error rolls back the batch's changes, including
when you catch that error inside a transaction.

## Stream typed rows

Use `.stream()` on a typed read to process rows as they arrive. The adapter
buffers one block, which ends at 512 rows, or at the end of the row that
brings it to 64 KB. Pass a smaller `chunkSize` for blocks of fewer rows. SQLite can allocate additional memory for a large row, a sort or
another query operation.
The stream holds its adapter connection until iteration ends or you close
it. Finish the stream before issuing another command on the same connection.
Other connections follow SQLite's locking rules while the native read steps.
`readOnly`, `lockTimeoutMs` and `forUpdate()` follow the SQLite transaction
rules. SQLite refuses `statementTimeoutMs` because native steps are synchronous.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter } from '@dbsp/adapter-sqlite';

const adapter = createSqliteAdapter(':memory:');
try {
  const orm = createOrm({ adapter, schema: schema({ employees: { id: 'integer', name: 'text' } }) });
  await orm.sql("CREATE TABLE employees (id INT, name TEXT)").all();
  await orm.insert('employees').values([{ id: 1, name: 'Ada' }, { id: 2, name: 'Bea' }]).execute();
  const query = orm.select('employees').orderBy('id');
  for await (const employee of query.stream({ chunkSize: 1 })) {
    console.log(employee);
    break;
  }

  const controller = new AbortController();
  const stream = query.stream({ chunkSize: 1, signal: controller.signal });
  await stream.next();
  controller.abort(new Error('Read canceled'));
  try {
    await stream.next();
    throw new Error('Expected the stream to reject after cancellation');
  } catch (error) {
    if (error !== controller.signal.reason) throw error;
    console.log(error.message);
  }
} finally {
  await adapter.close();
}
```

Breaking out of the loop closes the statement before the loop returns. An
abort closes a stream even when the consumer is paused and rejects iteration
with the signal's reason. A canceled stream waiting for a hook or connection
opens no SQLite statement. SQLite finishes a synchronous step already in
progress first. Borrowed streams yield back to Node between blocks.
Streaming uses `StatementSync.close()`, available on Node
24.22.3 and 26.15.1. Use `.all()` to collect the complete result in memory.

On 2026-12-28, a read of 100,000 ordered IDs and 256-byte labels gave the
medians below across five runs after discarding the first run in each
configuration. Each cell shows `.all()` / `.stream()`, whose blocks had 512
rows then, without the limit of 64 KB.
Memory is the sampled peak RSS increase during the read.

| Node | Connection | Total time (ms) | First row (ms) | Added peak RSS (MiB) |
| --- | --- | ---: | ---: | ---: |
| 24.22.3 | Borrowed | 227 / 238 | 192 / 14 | 104.5 / 12.9 |
| 24.22.3 | Worker | 267 / 270 | 227 / 15 | 125.3 / 11.5 |
| 26.15.1 | Borrowed | 222 / 258 | 174 / 14 | 105.1 / 13.1 |
| 26.15.1 | Worker | 275 / 310 | 211 / 15 | 134.0 / 17.5 |

## Transfer a table as CSV

`exportCsv()` writes the rows of a table as a stream of CSV bytes, and
`importCsv()` inserts the rows of such a stream, all of them or none. The
options and the file are the ones of the PostgreSQL adapter, described in
[Table Transfer (CSV)](../docs/guide/ddl-helpers.md#table-transfer-csv). The
guide also lists [the differences](../docs/guide/ddl-helpers.md#transfers-with-sqlite).

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter, migrateSqlite } from '@dbsp/adapter-sqlite';

const definition = schema({
  notes: {
    id: { type: 'integer', primaryKey: true },
    body: { type: 'text', nullable: true },
  },
});
const adapter = createSqliteAdapter(':memory:');
try {
  await migrateSqlite(adapter, { schema: definition });
  const orm = createOrm({ schema: definition, adapter });
  await orm.insert('notes').values([{ id: 1, body: 'a,b' }, { id: 2, body: null }]).execute();

  const file = orm.tables.notes.exportCsv();
  const chunks = [];
  for await (const chunk of file) chunks.push(chunk);
  console.log(Buffer.concat(chunks).toString()); // 'id,body\n1,"a,b"\n2,\n'
  console.log(file.rowCount); // 2

  await orm.transaction(async (tx) => {
    await tx.tables.notes.truncate();
    console.log(await tx.tables.notes.importCsv(chunks)); // 2
  });

  try {
    await orm.tables.notes.importCsv([Buffer.from('id\n3\nthree\n')]);
    throw new Error('Expected a refusal');
  } catch (error) {
    if (!error.where) throw error;
    console.log(error.where); // 'importCsv notes, record 2, column id'
  }
} finally {
  await adapter.close();
}
```

A transfer holds the connection of its adapter until it ends, and other
operations are refused meanwhile. Open a second adapter on the same file to
keep answering requests.

What differs from PostgreSQL:

- `NaN`, infinite numbers and dates, dates out of years 1 to 9999 and
  PostgreSQL arrays are refused by an import. A float `-0` becomes `0`.
- Other connections can only read during an import. In a journal mode other
  than `wal`, they cannot read either once the import is large.
- An import fed by an export needs two connections on one file, in `wal` mode.
- In a `transaction()`, a refused import leaves the earlier writes usable,
  unless SQLite ended the transaction. A row that comes before the row that it
  refers to is refused there, unless you run
  `PRAGMA defer_foreign_keys = ON` first.
- For several tables that agree, export them in one
  `transaction(..., { readOnly: true })`.
- An import does not reset the counter of generated keys.

## Run raw SQL, inspect plans and compile offline

`orm.sql(sql, params)` gives trusted, caller-authored SQL to SQLite's native
prepare interface. Give each statement its own call. The adapter refuses a second
statement and accepts trailing semicolons, whitespace and comments. Use `?` or
`?NNN` placeholders and bind `null`, strings,
finite numbers, bigint or `Uint8Array` values. Omitted trailing binds are SQL
NULL. Use an explicit `null` for an unused position before another value.
`.dump()` returns the original SQL and parameters. `.all()` returns column
names and values from `node:sqlite`, including rows from `RETURNING`. SQLite
INTEGER values are bigint, REAL values are numbers, BLOB values are `Uint8Array`,
and dates and JSON stored as text remain text. Use
`bigintReads: { key: 'number' }` for a safe conversion or `CAST(value AS TEXT)`
for decimal digits. Conversion runs after the statement executes, so a failed
conversion can follow a persisted write. `.execute()` runs the statement and
discards its returned rows.

To read a large raw result row by row, use
`for await (const row of adapter.streamRaw(sql, params, { chunkSize }))`. It takes one
`SELECT`, `VALUES` or `WITH`, and refuses a statement that writes. As with `.stream()`,
the connection serves nothing else until you read the last row or leave the loop. The
rows have the shape and the value types of `executeRaw()`. The connection is read-only
meanwhile, so a read of `pragma_query_only` gives 1.

Use `transaction()` for ORM transactions and savepoints. A raw statement that
ends a managed transaction invalidates its scope and rejects queued work. The
statement may already have committed changes. SQLite can discover raw changes
to savepoints at a later scope boundary. SQLite rolls back a transaction opened
by a root raw statement, and the ORM reports the error. Finish any transaction
you opened directly on a borrowed `DatabaseSync` before calling the ORM again.
Connection settings changed through raw SQL are
the caller's responsibility, including `PRAGMA foreign_keys=OFF` outside a
transaction, which lets writes proceed without foreign-key checks.
`PRAGMA query_only=OFF` lifts the `query_only` restriction. Writes still require
a writable connection. A setting changed inside a savepoint remains visible
after the savepoint is released. A top-level transaction requested with
`readOnly: true` restores the original flag when it ends. Writes made on a
writable connection persist if the transaction commits.

Call `.explain()` on a SELECT or `UNION ALL` to get the `detail` lines from
SQLite's `EXPLAIN QUERY PLAN`. `{ format: 'json' }` gives the native plan records
with numeric IDs. Field values and plan details can vary with SQLite releases.
SQLite refuses `{ analyze: true }`. `createSqliteCompileOnlyAdapter()` gives
the same SQLite `.dump()` results offline. To execute, pass a database path or
an open connection to `createSqliteAdapter`.

```js
import { createOrm, eq, schema } from '@dbsp/core';
import {
  createSqliteAdapter, createSqliteCompileOnlyAdapter, openSqliteDatabase,
} from '@dbsp/adapter-sqlite';

const definition = schema({ employees: { id: { type: 'integer', primaryKey: true } } });
const database = openSqliteDatabase();
try {
  const orm = createOrm({ schema: definition, adapter: createSqliteAdapter(database) });
  await orm.sql('CREATE TABLE employees (id INTEGER PRIMARY KEY)').execute();
  const inserted = await orm.sql('INSERT INTO employees VALUES (?) RETURNING id', [1], {
    bigintReads: { id: 'number' },
  }).all();
  const read = orm.select('employees').columns(['id']).where(eq('id', 1));
  const offline = createOrm({ schema: definition, adapter: createSqliteCompileOnlyAdapter() });
  const dump = offline.select('employees').columns(['id']).where(eq('id', 1)).dump();
  console.log(JSON.stringify({ inserted, plan: await read.explain(), sql: dump.sql, params: dump.params.map(String) }));
} finally {
  database.close();
}
```

## Unsupported SQL constructs

Use the default `main` schema. The SQLite adapter refuses `withSchema()`
when you select a schema. See [Rank rows and calculate windows](#rank-rows-and-calculate-windows)
for supported window projections. Use a scalar membership filter for `IN` over
bound values. See [Filter typed JSONB and lists](#filter-typed-jsonb-and-lists)
for typed list predicates. General native array expressions remain unavailable.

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

## PostgreSQL and SQLite API reference

The SQLite column shows the available behavior or the native mechanism that
could support an unavailable feature. The state applies to the SQLite adapter.

### Reads

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| `select()`, `from(orm.tables.x)`, `.columns()` | `SELECT employees.id, employees.name FROM pg_temp.employees` | `SELECT "employees"."id", "employees"."name" FROM "main"."employees"` | Available |
| `exprRef().as()`, `col()`, root `*` | Selected column aliases and `employees.*` | Same projection. The SQLite decoder uses the positions and actual wildcard columns returned by the driver | Available |
| `.all()`, `.first()`, `executeOne()`, `executeOneOrThrow()` | Typed execution of compiled `SELECT`. `.first()` can request one row | `.first()` uses a terminal limit when after-query hooks do not require the complete result. Compound order follows its explicit sort keys | Available for compiled reads |
| `eq`, `gt`, `lt`, `isDistinctFrom`, `isNull`, `and`, `or`, `not` | SQL scalar comparisons, `IS DISTINCT FROM`, NULL tests and Boolean predicates | Same operators for admitted scalar types and storage | Available by type |
| `defaultFilters`, `.withoutDefaultFilters()` | Adds the issuing read's predicates to WHERE and relation scope | Same plan and predicate injection on admitted reads | Available by query shape |
| `like`, case-insensitive `like` | `LIKE`, `ILIKE` with PostgreSQL collation rules | `GLOB` translation for binary matching and an adapter case-insensitive function. Locale rules can differ | Available with documented boundaries |
| `inArray`, `not(inArray(...))`, scalar `any` | `IN`, negated membership, `= ANY` | Typed membership with `json_each` and preserved SQL NULL semantics | Available by operand shape |
| `.orderBy()`, `.limit()`, `.offset()` | `ORDER BY employees.name DESC LIMIT 2 OFFSET 1` | SQLite ORDER/LIMIT/OFFSET with explicit NULL placement. An offset without a limit uses `LIMIT -1` | Available for admitted order expressions |
| `.paginate({ withCount: false })` | One limited read, with a possible next page when the requested page is full | Same behavior | Available |
| `.paginate()` with a total | Count the logical row source with `COUNT(*)` | Count the result of the complete admitted read, including DISTINCT, grouping and includes | Available |
| `.cursorPaginate()` | Typed keyset predicate plus stable sort/limit | Capture declared source cells and preserve their comparison, precision and NULL order | Available for admitted source orders |
| `.distinct()` | `SELECT DISTINCT employees."departmentId"` | `SELECT DISTINCT "employees"."departmentId"` for comparable declared outputs | Available by type |
| `.distinctOn()` | `DISTINCT ON (team)` with order selecting the representative | `row_number() OVER (PARTITION BY … ORDER BY …)` followed by a filter on the private rank | Available for admitted grouping and sort columns |
| Joined, windowed or grouped `.distinctOn()` | `DISTINCT ON` on the resolved row source | Rank the complete candidate input before paging | Available in ordinary SELECTs with declared keys and supported operands. When a name denotes both a source column and a different output, qualify the key and use `orderBy(exprRef('table.column'))` to select the source column. PostgreSQL may require a qualified name when SQLite accepts the shorter form. |
| `caseWhen()` over numbers, text, Booleans, UUIDs, dates, times, timestamps and JSONB documents | `CASE WHEN … THEN … END` | Same first-true-branch behavior and SQL NULL for an omitted else | Available by type |
| CASE over lists, plain `json` documents, bytes and enums | CASE with PostgreSQL common-type resolution | Project the column and choose in the application | Refused |
| `op('+')`, `op('-')`, `op('*')`, `op('/')`, `op('%')`, `fn('mod')` | Numeric operators of the common type of the operands | The same result type, with exact decimals and a check of the range and of a zero divisor at each step | Available for integer, decimal and double precision operands. `%` and `fn('mod')` are refused for double precision, as in PostgreSQL |
| `cast(count(), 'int')` | `CAST(count(*) AS int)` | `CAST("count"(*) AS int)` | Available |
| `coalesce()`, `fn('coalesce', …)`, `fn('nullif', …)` | `COALESCE`, `NULLIF` | COALESCE gives the common type of its values, and a single argument is its value. NULLIF gives NULL when its two values are equal, and otherwise the first one, which keeps its type next to an integer of another width and becomes a double precision number next to one. Two decimals are compared by value with an adapter function | Available by type |
| `fn('lower', …)`, `fn('upper', …)` | `lower(text)`, `upper(text)` under selected collation | Native ASCII case folding, with the same folding as PostgreSQL under the `C` collation | Available for text |
| Arbitrary `fn`, `op`, `unary`, `namedArg` | PostgreSQL built-ins, registered calls and named arguments | Admitted scalar subset. Additional SQLite calls need a known signature and value contract; PostgreSQL-only names have no automatic equivalent | Partial |
| `.selectExpression()` | FROM-less `SELECT expression` | The same statement, for a literal, a parameter, a cast, a calculation or a named scalar subquery. A number or a Boolean that is bound alone needs a `cast()`. A sequence, a clock and `generateSeries()` are refused | Available for typed scalars |
| `fn('generate_series', …)` / series source | `generate_series` set-returning function | Integer recursive CTE with bounded exhaustion and verified step, or a separately admitted extension | Refused |
| Builder `.count()`, `count`, filtered count, `count(distinct(...))` | `count(*) FILTER (WHERE …)`, `count(DISTINCT …)` | Native COUNT variants with exact bigint decoding | Available by predicate and input |
| `sum`, `avg` on integers | SUM and AVG with PostgreSQL numeric widths and rounding | Native safe cases and exact adapter callbacks `dbsp_integer_sum` / `dbsp_integer_avg` for wider results | Available by input |
| `min`, `max` | Native extrema, using type and collation | Native integer, binary text and SQL date extrema with typed decoding | Available by input |
| `.groupBy()`, `.having()`, aggregate read options | `GROUP BY`, `HAVING`, aggregate output projection | Same clauses with typed restrictions, including computed integer predicates and width-aware parameter admission | Available by type |
| Exact decimal comparison and sorting | `numeric` comparisons and ordering | Exact ordering over canonical text. Fixed-scale equality can search an index | Available for declared read operands |
| Exact decimal SUM, AVG, MIN and MAX | `sum(numeric)`, `avg(numeric)`, `min(numeric)`, `max(numeric)` | Exact adapter aggregates over canonical text | Available for declared columns and calculations |
| `.join()`, relation-column references, self-join aliases | `LEFT JOIN pg_temp.departments AS department ON employees."departmentId" = department.id` | Corresponding `LEFT JOIN "main"."departments" AS "department" ON …` using declared origins | INNER/LEFT portable shapes available |
| Relations `exists`, `some`, `none`, `every` | Correlated `EXISTS` / `NOT EXISTS` | Same witness and SQL NULL rules for the admitted direct relations | Direct forms available |
| `existsSubquery`, `inSubquery`, `outerRef` | `EXISTS (SELECT …)` / `IN (SELECT …)` | Same forms over declared ranges with scope and typed parameter checks | Available by body |
| Computed filters inside membership/presence queries | Computed predicates in correlated or detached subqueries | Typed scalar predicates on the body's own declared table, with ordinary column correlations | Available by body |
| Computed membership/presence filters in writes | Computed predicates in mutation subqueries | Typed predicates on the body's declared table, with ordinary column correlations | Available in ordinary UPDATE and DELETE by body |
| Scalar subqueries | Scalar aggregate or one-column `SELECT`. More than one row raises `21000` | Scoped aggregates and one-field reads in typed projections, supported root comparisons and named write sources. Empty results yield NULL and multiple rows raise `21000` | Available for admitted positions |
| `withCte()` and derived joins | `WITH name AS (SELECT …)` with CTE output names | Chains of typed named reads and sources, with qualified named outputs in ordinary INNER and LEFT JOINs | Available for admitted reads |
| JSONB documents from a CTE as scalar inputs | CTE output can supply a JSONB document to an extraction inside a scalar expression | The same extraction with the adapter functions | Available |
| Materialization options | `AS MATERIALIZED` / `AS NOT MATERIALIZED` | SQLite's native materialization hints on a named SELECT or typed source | Available |
| Authored `orm.recursive()` reads | `WITH RECURSIVE` with a caller-provided anchor and step | Native recursive UNION or UNION ALL with one direct recursive input, typed positional outputs and an optional int32 depth bound | Available for admitted arms and receivers |
| Ordinary `.include()` to-one, to-many, nested, ordered or limited | Declared JOIN, correlated JSON or LATERAL selected by the planner | Correlated JSON with each parent's own filters, order and limit, or a declared to-one JOIN | Available for ordinary typed reads and for the receiver of a named read |
| Flat NQL include with a per-parent limit | LEFT JOIN LATERAL with ordered child selection | Ordered selection of related primary keys followed by LEFT JOIN | Available on direct declared paths with non-null primary keys |
| To-one LATERAL hint with equivalent JOIN output | LEFT JOIN LATERAL with dotted fields | LEFT JOIN preserves the root and dotted fields. A zero limit produces a null child | Available for equivalent to-one requests |
| Recursive `.include()` on a self-reference | Correlated recursive CTE with an array of visited keys | Correlated recursive CTE with exact integer, UUID or binary text keys and typed JSON rows | Available in top-level typed `.all()` and `.first()` reads |
| Many-to-many or authored `where` inside a JSON include | Shape-specific relation contracts and diagnostics | Shared refusals | Not yet |
| `DISTINCT` with an include | The list of related rows is one `jsonb` value, which DISTINCT compares. A JOIN include is refused | The list is one JSON text, which DISTINCT compares. A JOIN include is refused with the same error | Available. A JSON document in the include needs the relation key among the outputs |
| `DISTINCT ON` with an include | The JSON or JOIN include of the kept row | Rank the roots, then keep the include of the first one | Available |
| Include in a set-operation arm | `\| flat` in NQL. Nested rows are refused | Same flat rows, with a per-parent limit too. Nested rows are refused | Available for flat includes |
| Include in a named read | Any include in the receiver, and `\| flat` in a producer. Nested rows in a producer are refused | Same rule | Available for a receiver that reads a table, and for flat includes in a producer |
| `rowNumber`, `rank`, `denseRank` | `row_number()`, `rank()`, `dense_rank()` over column partitions and sorts | Native bigint results, peer groups and PostgreSQL default NULL placement | Available in named read projections |
| `wCount`, `wSum`, `wAvg`, `wMin`, `wMax` | Window aggregates with native default frames | Native count and typed extrema. Integer and decimal sums and averages preserve exact results through adapter callbacks | Available by input. Floating SUM/AVG and decimal window extrema are refused |
| `lag`, `lead` | Native offset functions | One previous or next declared value, with typed decoding and explicit NULL placement | Available with a window order |
| Ordering or predicates on exact decimal window outputs | Numeric ordering and predicates | Sort the decimal output or filter it in the receiver of a named read | Available for declared read operands |
| Window output and `.distinctOn()` in one SELECT | The window is evaluated before rows are reduced by DISTINCT ON | Evaluate the window over its complete input before keeping the representative rows | Available in ordinary SELECTs |
| `.unionAll()` | `SELECT … UNION ALL SELECT …`, preserving nested grouping | Native UNION ALL with matching positional storage and decoding and the first arm's keys | Available for named reads from one scope |
| `.distinctOn()` in named reads or `unionAll()` arms | Named or parenthesized SELECT with `DISTINCT ON` | Keep each rank and its bounds within its SELECT and expose the listed public fields | List the output columns of each ranked SELECT. Use `unionAll()` for every enclosing set operation. |
| `.union()`, `.intersect()`, `.except()` | Native compound operators, including NULL equality at output positions | Native equivalents for integers, booleans, binary text and canonical fixed-scale decimals | Available by input type |
| `.intersectAll()`, `.exceptAll()` | Native ALL variants | Counted occurrences in one native statement with the same typed equality | Available by input type |
| Compound `.orderBy()`, `.limit()`, `.offset()` | Compound-tail clauses on visible left output names | Whole-result tail with explicit PostgreSQL NULL ordering. Nested compounds retain their own tail | Available for named output sorts and pagination |
| JSONB whole-document `eq` and `neq` | JSONB equality ignores object key order, compares exact numeric values and preserves array order and multiplicity | Exact parsed comparison for typed JSONB operands | Available for reads and ordinary UPDATE and DELETE |
| JSONB `op('->')`, `op('->>')`, `op('@>')` | Native path operators and containment | `dbsp_jsonb_extract`, `dbsp_jsonb_text`, `dbsp_jsonb_contains` with exact parsing | Available for declared JSONB columns of the table read, of joined tables and of named reads |
| Computed functions over chained JSONB extraction | `lower(payload -> 'child' ->> 'label')` | Native adapter functions preserve exact JSONB numeric text | Available for computed projections, declared predicate scopes and ordinary UPDATE and DELETE filters |
| JSONB key existence | `?`, `?\|`, `?&` and the corresponding `jsonb_exists` functions | Native `json_each` over the top-level object or strings | Available for declared inputs in reads and ordinary UPDATE and DELETE |
| Typed key, list and JSONB filters inside `EXISTS`, `IN` and direct relation filters | Predicates use the declarations of the inner range | Use the same inner declarations in reads and ordinary UPDATE and DELETE | Available by body |
| JSON and JSONB constructors and aggregates | `json_build_object`, `jsonb_build_array`, `json_agg` and related functions | Native JSON assembly with typed tokens, aggregate order and JSONB normalization | Available for typed projections |
| Extracted JSONB text as a key | `->>` in ORDER BY and aggregates, or as a named output in `GROUP BY`, `DISTINCT` and set operations | The same clauses over the text of `dbsp_jsonb_text`. Text sorts in binary order | Available |
| A cast of text to an integer, `numeric` or `boolean` | `CAST(details ->> 'price' AS numeric)` | `dbsp_text_cast`, with an error for a text that is no value of the type | Available |
| Whole JSONB documents in grouping, sorting, `DISTINCT` and set equality | JSONB comparison | Use a field that `->>` extracts | Refused |
| List assignment, read and NULL test | PostgreSQL one-dimensional array value | JSON text using a declared element codec | Available for supported element types |
| List containment, contained-by and overlap | `@>`, `<@`, `&&` on arrays | Typed `json_each` preserves SQL NULL and compares matching element types | Available for reads and ordinary UPDATE and DELETE |
| `.array()`, `unnest()`, array aggregation | Native ARRAY, `unnest`, `array_agg` | JSON lists and `json_each` with checked element types and ordinals. General multidimensional arrays have no direct representation | Refused |
| `cast(temporal, 'text')` | Session-dependent formatting for timestamp with time zone | No portable equivalent to arbitrary PostgreSQL session formatting. Use a typed temporal value with explicit application formatting or a numeric revision | Refused |

### Writes and batching

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| `.insert().values()` for one row | `INSERT INTO pg_temp.employees (…) VALUES (…)` | `INSERT INTO "main"."employees" (…) VALUES (…)` with typed assignments | Available for one explicit row |
| All defaults, generated and optional fields | `DEFAULT VALUES` or omitted target fields | Omit columns from explicit assignments. Native SQL supports `DEFAULT VALUES` for an entirely defaulted row | Partial |
| Insert SQL expressions | Expressions in VALUES with target coercion | `fn('now')` evaluates statement time for a timestamp assignment | Available for admitted expressions |
| Multi-row insert | Multi-row VALUES or typed array batching | One native VALUES statement for rows with the same fields. Mixed fields use live defaults. With `RETURNING`, mixed inserts yield rows in input order | Available |
| `.returning()` and typed conversions | Top-level `RETURNING` with target names, expressions and row images | Declared columns with typed decoding. SQLite returns the row image before AFTER triggers | Available for declared columns |
| `.returning({ matchInput: true })` | Input-aligned rows under validated identity rules | `DO NOTHING` can yield no row and raw RETURNING order is arbitrary. Prove input identity or run bounded writes inside one transaction | Refused |
| `RETURNING` as the source of another statement | DML in `WITH` with exposed rows | SQLite rejects data-changing WITH. Typed staging within one writer transaction where the public contract permits it | Refused |
| `insert(table).from(...)` | INSERT from a typed SELECT, with projection and assignment checks | `INSERT … SELECT` with typed JSON rows or named SELECT outputs | Available for admitted sources |
| `.update().set()` | Native UPDATE with typed assignments and predicates | Native UPDATE with calculated, text and temporal assignments, typed filters and unrestricted-write protection | Available for admitted assignments and filters |
| `.batchSet()` | `UPDATE … FROM` and optional duplicate-match checks | One JSON source in `UPDATE … FROM`, with distinct portable match keys | Available for ordinary `batchSet()` |
| `.delete()` and related-row guards | DELETE with checked filters and relation predicates | Native DELETE with the admitted WHERE/EXISTS compiler and write guards | Available for admitted filters |
| `.upsert().values(...)`, DO NOTHING/DO UPDATE, update-side filter | `ON CONFLICT (…) DO NOTHING` or `DO UPDATE … WHERE …` | Native `ON CONFLICT` on a declared primary or complete unique key with the admitted assignments and predicates | Available by input shape |
| Composite and partial-index conflict targets | Key list and optional predicate in `ON CONFLICT` | Composite targets can name a complete primary or unique key | Partial-index targets refused |
| `ON CONSTRAINT name` conflict targeting | `ON CONFLICT ON CONSTRAINT name` | `onConflictConstraint()` with the name of a declared primary key or unique constraint. SQLite has no name syntax, so the statement lists the columns of that key. Without `set`, `doUpdate()` assigns every column of the row, the key included | Available for declared keys |
| `.upsert().from(...)` with a named SELECT or batch source | INSERT from a query or batch with conflict clause | Typed assignment and a duplicate-key check for `DO UPDATE` proposals | Available for admitted sources |
| `batchValues()` root and joined source | Typed batch source using `unnest` and ordinality | Typed `json_each` rows and bigint ordinality | Available for portable scalar types |
| `withCte().fromUnnest()` | A CTE from typed arrays, with optional indexed staging | Named typed `json_each` rows for reads, inserts and upserts | Available for portable scalar types, with `withIndex()` |

### Transactions and connections

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| `createPgAdapter`, `createSqliteAdapter`, `openSqliteDatabase` | Owned pool checkout, borrowed `PoolClient` and managed connection lifecycle | Borrow one caller-owned `DatabaseSync`, holding a queue and connection-local functions during ORM work | Available with embedded ownership |
| Borrowed integer read mode | pg result parser and declared typed output conversions | `StatementSync.setReadBigInts()` and positional decoding isolate the caller's connection default | Available |
| Borrowed connection-wide array mode | Driver array rows have their own result handling | SQLite `StatementSync.setReturnArrays(true)` works for caller statements. Connection-wide mode is refused on borrow | Per-statement alternative available |
| `transaction()` / savepoints | `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and rollback to savepoint | Read-write `BEGIN IMMEDIATE`, native commit/rollback and savepoints | Available |
| `transaction(callback, { readOnly: true })` | PostgreSQL read-only transaction | Enables `PRAGMA query_only` at entry and restores its previous value when the transaction ends. Native SQL can change the flag during the transaction | Available for top-level transactions |
| `transaction({ isolationLevel })` | PostgreSQL isolation-level clauses and guarantees | Serializable scope accepted. Other PostgreSQL snapshot/freshness promises need explicit SQLite file and connection semantics | Partial |
| `lockTimeoutMs` | PostgreSQL lock wait limit | Bounds writer admission using native SQLite waiting on a worker or cooperative retries on a borrowed connection | Available for writer locking |
| `forUpdate`, NOWAIT, SKIP LOCKED | Native per-row lock modes, immediate failure or skipped locked rows | SQLite can serialize a writer transaction. The writer lock covers the database, and SQLite has no equivalent per-row skip contract | Available for admitted writer-based claims |
| `statementTimeoutMs` | Server-side statement execution deadline | Requires native SQLite statement interruption or progress callbacks in the driver | Refused |
| `transactionTimeoutMs`, `idleInTransactionTimeoutMs`, `signal` | Server/session timeouts and managed checkout cancellation | The adapter refuses these options before the transaction callback runs | Refused |
| `connectionParameters`, `setTransactionParameters()` | PostgreSQL connection variables and transaction-scoped settings | Allowlisted PRAGMAs with verified ownership, restoration and scope, separately from PG-only variables | Refused for the PG configuration surface |
| `withPinnedConnection()` | An exclusive physical `PoolClient` for a callback | The one connection, which other work of the adapter waits for. Outside a transaction, each statement commits by itself, and `transaction()` inside is a real one. `signal` is refused: a callback cannot be taken off the only connection | Available |
| Root ORM during an active transaction | Unpinned work can use another checkout | Use the callback's `tx` on its connection. A root call outside an active SQLite transaction waits in the connection queue. Finish an active transaction before waiting on another busy connection. A separate WAL reader sees committed data | SQLite scopes available |

### Schema and migrations

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| `schema()`, `generateDDL()` | Portable and PostgreSQL-specific CREATE TABLE definitions | SQLite affinity, CHECK constraints and logical type declarations. DDL currently generates ordinary tables | Available for portable shapes |
| Column casing, naming and validation | PostgreSQL physical-name resolver, identifier limits and quoting | Quoted identifiers over declared names, with SQLite catalogue case handling | Available with SQLite naming rules |
| Types, column defaults and `now()` | Native declared types, default expressions and transaction time | SQLite type/codec declarations, verified defaults and statement clock for translated `now()` | Available for admitted shapes |
| Enums, enum label order and evolution | Native ENUM declaration, PostgreSQL label order and updates | Declared scalar enums use TEXT and a named CHECK. Typed reads use declaration order. Migrations can add a label after an existing one, or remove one that no row has. | Available for scalar enum columns |
| Generated identity, rowid and sequence defaults | PostgreSQL identity options, independent sequences and `nextval()` | SQLite `INTEGER PRIMARY KEY` and AUTOINCREMENT. Managed rebuild carries sequence high-water. A general sequence needs a separate allocation policy | Rowid counterpart available |
| UNIQUE, CHECK, FK and lookup indexes | Named constraints, FK actions and generated lookup indexes | SQLite constraints and existing shared FK lookup logic. Fixed-scale text is required for decimal keys | Available for admitted constraints |
| Index keys, predicates, expressions, collations, operator classes | PostgreSQL key/partial/expression indexes and operator classes | Managed portable indexes and proof of observed identity. Additional expressions/predicates need a SQLite contract; PostgreSQL operator classes are database-specific | Partial |
| Generated columns and expression defaults | Generated stored expressions and server defaults | SQLite STORED/VIRTUAL and dialect-specific defaults are candidates. Portable defaults and the observed catalogue subset are available | Partial |
| Views, triggers and dependencies | PostgreSQL objects and dependency catalogue | SQLite rebuild preserves supported existing dependencies. Declared creation/evolution needs dedicated SQLite definitions and proof | Preservation available |
| `getSchemaFromDb()` | Schema with relations, built from the catalogue, with `warnings` | Same function over the SQLite catalogue. A table with a type that the file does not explain is left out and named in `warnings` | Available |
| `introspect()`, `IntrospectionOptions` | PostgreSQL catalogue queries with hierarchy and metadata | SQLite catalogue + PRAGMA snapshot with warnings and physical facts available even when a fact is unread | Available for declared SQLite contract |
| `compareSchemata()` and drift summary | Shared comparison with PostgreSQL type, default and name rules | Shared comparison with SQLite rules and separate physical observations | Available |
| Expression/canonicalization proof helpers | PostgreSQL server-derived canonical expression proof | Bounded SQLite catalogue and affinity checks. Dialect-specific evidence for remaining expression shapes | Partial |
| Migration plan, destructive approval and migration SQL | `migratePg` and PostgreSQL generation/check paths | `migrateSqlite` performs an ordered check/apply plan with destructive approval and native or rebuild steps | Available for admitted transitions |
| `generateDownSQL()` or reversal | Generated PostgreSQL reversal with data constraints | `migrateSqlite()` with the former schema, its losses and its check. See [Go back to the previous schema](#go-back-to-the-previous-schema) | No down-SQL function |
| `migratePg` / `migrateSqlite` startup, check and apply | PostgreSQL managed transition and catalogue proof | SQLite rechecks under the writer and applies changes and application steps in one transaction | Available for SQLite lifecycle |
| Application once/assert step APIs | Transaction-owned operations and PostgreSQL lifecycle receipts | SQLite application steps and an atomic same-transaction outcome | Available for admitted steps |
| Native SQL in application steps | `migratePg` application steps can use `tx.query()` | `migrateSqlite` permits typed builders and refuses native SQL in checks and application steps | PostgreSQL only |
| Adopt an existing aligned schema | PostgreSQL named-object and historical ledger adoption | Check the physical SQLite snapshot. A historical identity receipt needs a separate proven case | Aligned catalogue check available |
| Transition classification, postconditions and re-read | PostgreSQL transition commands, guarantees and owned recovery | SQLite comparison, equivalence, atomic rebuild and re-read. Export common checked outcomes where a caller needs them | Available through SQLite migration |

### ORM table helpers

On a borrowed connection, the helpers see the catalogue rows its authorizer exposes.

Run one native `CREATE`, `ALTER` or `DROP` with `adapter.executeDDL()`.
It accepts a complete trigger body and surrounding SQL comments. For other
commands such as `VACUUM` and `ANALYZE`, use `adapter.executeRaw()`.
Use `migrateSqlite()` when multiple schema and application steps must commit
together.

```js
import { createOrm, schema } from '@dbsp/core';
import { createSqliteAdapter } from '@dbsp/adapter-sqlite';

const adapter = createSqliteAdapter(':memory:');
try {
  await adapter.executeDDL('CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL)');
  const definition = schema({ orders: { id: { type: 'integer', primaryKey: true, autoIncrement: true }, code: 'text' } });
  const orm = createOrm({ schema: definition, adapter });
  const orders = orm.tables.orders;
  await orders.indexes.create({ name: 'orders_code', columns: ['code'] });
  const indexes = await orders.indexes.list();
  console.log(indexes.map(({ name }) => name)); // ['orders_code']
  await orders.indexes.drop(indexes[0]);
  await orders.truncate({ restartIdentity: true });
} finally {
  await adapter.close();
}
```

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| `orm.tables.x.truncate()` | `TRUNCATE`, identity and cascade options | Clears an ordinary table in a writer transaction. Refuses cascading, incoming keys and DELETE triggers. A self-referencing `SET NULL` or `SET DEFAULT` requires explicit DELETE if an UPDATE trigger can fire. `restartIdentity` resets AUTOINCREMENT. | Available for admitted tables |
| `orm.tables.x.vacuum()` | `VACUUM` / `VACUUM FULL`, optionally `ANALYZE` | Native `VACUUM` is file-scoped. `ANALYZE` or `PRAGMA optimize` covers planning statistics | File-level alternative, helper refused |
| `orm.tables.x.storageSize()` | PostgreSQL relation size functions | Reports table and index B-tree bytes using DBSTAT. | Available when DBSTAT is accessible |
| `orm.tables.x.exportCsv()` | `COPY ... TO STDOUT` | Writes the same file. Checks each stored value as a typed read does. | Available for ordinary tables |
| `orm.tables.x.importCsv()` | `COPY ... FROM STDIN` | Inserts the rows of the file in one transaction or savepoint. Refuses a value that the column would change. | Available for ordinary tables |
| `orm.tables.x.alterColumn()` | `ALTER TABLE … ALTER COLUMN` | `setNotNull: true` or `false`. Use `migrateSqlite()` for other changes. | Available for nullability |
| `orm.tables.x.indexes.create()` | `CREATE INDEX`, including PostgreSQL-only options | Ordinary column and expression indexes with optional `unique` and `ifNotExists`. | Available for SQLite options |
| `orm.tables.x.indexes.drop()` and `orm.ddl.dropIndex()` | `DROP INDEX` and PostgreSQL concurrency options | Resolves the live index under a writer transaction. A listed entry must still match its table and definition. Change implicit indexes through their owning constraints. | Available for ordinary indexes |
| `orm.tables.x.indexes.list()` | PostgreSQL index catalogue | Reads live indexes, including implicit constraint indexes. | Available |
| `orm.tables.x.indexes.exists()` | PostgreSQL index catalogue existence check | Checks the live index name and owning table. | Available |
| `adapter.executeDDL()` | Direct guarded PostgreSQL DDL | One native `CREATE`, `ALTER` or `DROP` through the adapter queue. | Available |

### NQL

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| NQL reads | Shared NQL grammar and planner, PostgreSQL SQL renderer | The NQL tag and direct bundles support ordinary reads, sets and `WITH`. The final plain read can follow a proven relation key from a binding. See [SQLite compatibility](../docs/nql/index.md#sqlite-compatibility). | Available for typed reads |
| NQL named results and multi-statement execution | Separate statements with read and write bindings, including writes from query sources | Run ordered programs with scalar captures, `INSERT` and `UPSERT` from a binding, and ordinary, `WITH`, or set results in one writer transaction. A captured read can supply the key for a later relation read. | Available for scalar captures |
| NQL writes directly from a declared table | Read a declared table when the source and target satisfy name and type checks | Copy the columns by name when both tables have the same column names and compatible types. Otherwise bind a `SELECT` with a named projection, and insert or upsert from that binding. A `select` after the copy names the columns to return | Available |

### Observability and execution

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| `.dump()`, `createDump()`, SQL and bind inspection | Compiled SQL and parameters, plan metadata and warnings | Compiled SQLite SQL and parameters through the normal dump path. Scoped metadata depends on the operation | Available for compiled queries |
| `.explain({ format })` | PostgreSQL `EXPLAIN`, text or structured formats | Native `EXPLAIN QUERY PLAN` detail lines or records | Available for compiled reads |
| `.explain({ analyze: true })` | `EXPLAIN ANALYZE` executes and reports runtime details | SQLite supplies plan details through `.explain()` | Execution analysis refused |
| Query and mutation hooks, observers and correlation | Shared ORM lifecycle, plus PostgreSQL-specific adapter diagnostics | Shared hooks on admitted paths. Hook receipts and metadata are verified by operation. Raw or unsupported paths keep their documented behavior | Partial |
| Statement preparation and stale-plan replay | Driver-managed prepared statements and reprepare/guard paths | SQLite prepares each request and can reprepare at native step. Bounded statement reuse with schema/invalidation and bind/row mode ownership | No separate cache |
| Compiled template and parameter-bind caches | PostgreSQL cached compile/capture APIs | Reuse the capture contract after proving SQLite rendering, parameters and scope | No SQLite capture port |
| Proxy/compile-only adapter | PostgreSQL compile-only and proxy surfaces | `createSqliteCompileOnlyAdapter()` generates SQL and binds offline | Compile-only available |
| `orm.sql()` raw SQL | Native PostgreSQL SQL, parameters and explicit outputs | Native SQLite SQL with `?` or `?NNN` binds, native rows and the ORM transaction queue | Available outside managed migrations |
| Typed `.stream()` | PostgreSQL cursor/FETCH and checked transaction cleanup | Statement iterator with bounded pulls, positional decoding and cancellation between native steps | Available for admitted reads |
| Raw SQL streaming | `adapter.streamRaw()` with a raw cursor | `adapter.streamRaw()` with the row shape and value types of `executeRaw()`, for one `SELECT`, `VALUES` or `WITH` that writes nothing | Available on the adapter |

### Command line

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| CLI generation, drift checks and migration commands | PostgreSQL-oriented dbsp CLI using public adapter/schema APIs | `generate ddl --dialect sqlite`, `verify --db sqlite:<path>`, `introspect --db sqlite:<path>` and `migrate --db sqlite:<path>` use the linked private adapter. | Generation, verification, introspection and migration available |
| CLI export/import and REPL `COPY` | PostgreSQL `COPY`, CLI export and REPL execution | `.dump` and `.load` of `dbsp repl` | CSV files available, no SQL `COPY` |

### PostgreSQL features and SQLite alternatives

| DBSP API | PostgreSQL | SQLite | State |
| --- | --- | --- | --- |
| Row-level security, declared with `withRowSecurity()` of `@dbsp/adapter-pgsql` | `ALTER TABLE … ENABLE ROW LEVEL SECURITY`, `CREATE POLICY`, database roles | SQLite has no server-side row policy. Give SQLite a schema without it and use a default filter for query selection or a file per tenant for isolation | PostgreSQL-specific |
| Roles, GRANT/REVOKE and session-role operators | PostgreSQL role and privilege statements | SQLite relies on application authorization and file access, with separate files where isolation is needed | PostgreSQL-specific |
| `withSchema()`, qualified names and cross-schema defaults | PostgreSQL named schemas and search path | SQLite adapter targets `main`. ATTACH is a separate multi-file capability with cross-file atomicity and constraint rules | One database per bound adapter |
| `withAdvisoryLock()` | `pg_advisory_*` via session or transaction scope | Serialize a writer transaction for SQLite writes. A lease spanning transactions needs its own contract | No matching native lock |
| Concurrent index create/drop/reindex | PostgreSQL concurrent index operations | SQLite uses one writer for DDL. Reader visibility under WAL is a separate behavior | PostgreSQL-specific |
| Partitions, inheritance, foreign tables and materialized views | Native PostgreSQL catalogue/DDL features | Candidate alternatives include application routing, SQLite virtual tables or explicitly maintained derived tables. Their guarantees differ | PostgreSQL-specific |
| PostgreSQL range types and exclusion constraints | Native range operators and exclusion constraints | Explicit interval fields and a writer-guarded overlap check with stated NULL/unbounded policy | No direct equivalent |
| General `nextval()` / sequences | Nontransactional PostgreSQL sequences | A rowid identity covers one key. An application counter can offer a transactional allocation with a different rollback contract | PostgreSQL-specific |
| ParadeDB Boolean search, fields, ranking and BM25 indexes | ParadeDB operators, tokenizer and index-backed scoring | Native FTS5 search and `bm25()` on an enabled build. SQLite scoring and query grammar differ | SQLite has a search counterpart |
| `l2Distance()`, `rawDistance()` and `cosineDistance()` | Exact Euclidean distance, cosine distance and cosine similarity through pgvector | [Typed exact scores](#search-by-vector-distance) over declared float32 vectors with application-installed sqlite-vec | Available for exact search |
| pgvector inner product and approximate HNSW/IVFFlat | Inner-product operator and approximate index classes | The typed adapter refuses `innerProduct()`. Applications can create and query native sqlite-vec `vec0` tables through raw SQL. | PostgreSQL-specific operator and index classes |
| Server driver parser registration, binary formats and notifications | PostgreSQL wire types, parser registration, LISTEN/NOTIFY | Embedded typed statements and application notifications where needed. No server transport | PostgreSQL-specific |
| PostgreSQL extensions and configuration | Server extension ABI, raw operators and connection/pool health options | SQLite functions, aggregates and virtual tables have a separate ABI and ownership contract. Embedded diagnostics can report handle/database readiness | Engine-specific |
| Transition claims, observations, authorization journal, persistent run IDs and recovery | PostgreSQL exported ledger and managed recovery APIs | Native SQLite migration is one writer transaction with rollback on failure. No separate journal is needed for the delivered operation | PostgreSQL-specific |
| Transition reservations, release, readdress, guarded replay, reinitialization | PostgreSQL identity and ledger contracts | SQLite can re-read the catalogue after rollback or use checked atomic replacement; PostgreSQL object identity does not transfer | PostgreSQL-specific |
| `normalizeSQL` and AST/diagnostic export families | PostgreSQL `normalizeSQL`, compiler helpers and diagnostics | Shared internal AST helpers; SQLite-specific diagnostics and native SQL have separate public contracts | Engine-specific exports |
