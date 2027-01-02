---
title: Managed schema history
---

# Managed schema history

Create the PostgreSQL physical model once for the target schema before comparing
versions. `compareSchemata(desiredPhysical, databasePhysical)` returns the
stamped diff that `generateMigrationSQL(diff)` consumes; schema and naming are
therefore not per-call options.

`dbsp plan` and its no-argument `dbsp apply` path do the same before transition
planning: they build `createPgPhysicalModel({ mode: 'logical', model, schema,
dbCasing })` once from the schema file. Declaration addresses, comparison and
transition operations then use `physical.model`; no plan or preflight command
maps declared identifiers independently.

DBSP records managed intent and verified outcomes in its ledger; it does not
make local SQL files an execution authority. The live catalogue remains the
authority for what a database contains.

Use `plan` to create a durable, reviewable record, `apply` to execute it,
`inspect` to read its address and state, and `reconcile` after an interrupted
run. `release` and `preflight --reinitialize` are explicit administration
operations with their own safety checks. A no-argument `apply` persists before
presentation; `apply <run-id>` executes only the recorded plan.

For caller-owned SQL, use `generate ddl` as rendering output and execute it
under the caller's own controls. It is not part of the managed apply protocol.

## Leave a change out of a migration

When a comparison gives a diff, you can filter its `changes` by `kind`, for a change that stands alone: a comment, a CHECK
constraint, or an index that no foreign key needs. Filter both the kinds that add and that drop it.

```typescript
import {
  compareSchemata,
  createPgPhysicalModel,
  generateDownSQL,
  generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

const desired = schema(
  { teams: { id: 'integer', size: { type: 'integer', nullable: true } } },
  { teams: { checkConstraints: [{ name: 'size_positive', expression: 'size > 0' }] } },
);
const current = schema({ teams: { id: 'integer' } });
const diff = compareSchemata(
  createPgPhysicalModel({ mode: 'logical', model: desired.model, schema: 'public' }),
  createPgPhysicalModel({ mode: 'logical', model: current.model, schema: 'public' }),
);
expect(diff.changes.map(({ kind }) => kind)).toEqual(['add_column', 'add_check_constraint']);

const withoutChecks = {
  ...diff,
  changes: diff.changes.filter(({ kind }) => !kind.endsWith('_check_constraint')),
};
expect(generateMigrationSQL(withoutChecks)).toEqual([
  'ALTER TABLE "public"."teams" ADD COLUMN "size" INTEGER;',
]);
expect(generateDownSQL(withoutChecks)).toEqual([
  'ALTER TABLE "public"."teams" DROP COLUMN "size";',
]);
expect(generateDownSQL(withoutChecks, { includeDestructive: false })).toEqual([]);
```

`summary` and `hasDestructive` of such a copy still count the changes that you left out.

Other changes go together. Keep them all, or leave them all out:

- an enum that becomes text: `drop_enum` also writes the new type, the default and the collation of its columns;
- a key that comes back after it lost a column: `drop_column` also writes the key;
- a policy that is replaced, which is a `drop_policy` and a `create_policy`: without the second, the table can show rows to more readers;
- a sequence and the default that calls it, or an enum and a column of that enum: PostgreSQL refuses the second without the first.

To put off such a group, declare what the database has now, and compare again.

`generateDownSQL` reverses what is in the diff that you give it, so give it the same one. It has its own
`includeDestructive`: with `false`, it also leaves out a reverse that destroys data, so a column that the migration added
stays. Some changes have no reverse, such as a label added to an enum: the SQL then has a comment in their place.

## What migration SQL removes

A generated `DROP` removes the object the plan names and what PostgreSQL treats as
part of it, such as the indexes of a dropped column. The SQL of
`generateMigrationSQL`, `generateDownSQL` and `generateDDL` contains no `DROP … CASCADE`.
When PostgreSQL records that an object the plan does not remove depends on the
removed one, it refuses the statement, usually with `2BP01`, and names that object,
in whatever schema it is. Remove or change it first, then run the migration again.
PostgreSQL does not record a name that only appears in the body of a function
written as a string, as in PL/pgSQL: that function stays, and a call fails when it reaches that name.

An index, materialized view, trigger or routine marked `DEPENDS ON EXTENSION` goes
with its extension, unless an object that stays depends on it.

Run the SQL in one transaction, so that a refusal leaves nothing half done:

```typescript
// doctest: real-db-only — runs the generated SQL
import {
  comparePgDatabaseSchema,
  createPgAdapter,
  createPgPhysicalModel,
  generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

await pool.query(`
  CREATE SCHEMA removal_guide;
  CREATE SCHEMA removal_reports;
  CREATE TABLE removal_guide.employees (id integer CONSTRAINT pk_employees PRIMARY KEY, badge integer);
  CREATE VIEW removal_reports.badges AS SELECT badge FROM removal_guide.employees;
`);

const app = schema({ employees: { id: { type: 'integer', primaryKey: true } } });
const diff = await comparePgDatabaseSchema(
  createPgAdapter(pool),
  createPgPhysicalModel({ mode: 'logical', model: app.model, schema: 'removal_guide' }),
);
const statements = generateMigrationSQL(diff);
expect(statements).toEqual([
  'ALTER TABLE "removal_guide"."employees" DROP COLUMN "badge";',
]);

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const statement of statements) await client.query(statement);
    await client.query('COMMIT');
    return 'migrated';
  } catch (error) {
    await client.query('ROLLBACK');
    return (error as { detail?: string }).detail;
  } finally {
    client.release();
  }
}

expect(await migrate()).toBe(
  'view removal_reports.badges depends on column badge of table removal_guide.employees',
);

await pool.query('DROP VIEW removal_reports.badges');
expect(await migrate()).toBe('migrated');

await pool.query(`
  DROP TABLE removal_guide.employees;
  DROP SCHEMA removal_guide, removal_reports;
`);
```

This applies to newly rendered SQL. A plan that `dbsp apply` already recorded keeps
its statements.

- Forward removals name an object that must exist where the statement has no
  `IF EXISTS`: an extension, an enum or an identity already gone is an error.
- A primary key is removed under the name it has in the database, such as
  `employees_pkey` when PostgreSQL named it. One that dbsp adds to a table has the
  [name that the schema declares](/guide/schema#primary-key-its-order-its-name-or-none), or `pk_<table>`,
  shortened when it exceeds 63 bytes. PostgreSQL names the ones it creates on partitions.
- Removed tables go in one statement, and so do removed extensions, so two that
  depend on each other can both go.
- A table that belongs to a removed extension goes with the extension and has no
  statement of its own.
- When the diff also changes existing columns, removed enums, extensions and
  sequences go after those changes, so after the new enums, extensions and
  sequences are created. If a new one takes a name that a removed one still holds,
  PostgreSQL refuses it, and the error's hint says to use two migrations: the
  first frees the name, the second creates the new object and what uses it.
- A policy that reads a removed column must be in the plan too. When the schema
  does not declare the row-level security of that table, dbsp does not compare its policies, and
  PostgreSQL refuses the column.
- `generateDDL({ includeDropStatements: true })` drops the tables it is about to
  create, with their partitions.

### What a schema file cannot declare

`dbsp apply` tells two kinds of absence apart:

- **A column that the file no longer declares** is a removal, because the file could declare it. The
  plan asks for your acceptance before it destroys something.
- **An identity**, which the file has no way to declare, is left alone. `dbsp apply` applies the rest
  of the plan. One warning, printed after the plan or after the report that nothing else differs,
  names each column that the file declares and whose identity stays. `dbsp verify` reports each one
  as the warning `identity_mismatch`.

To remove an identity, run `ALTER TABLE … ALTER COLUMN … DROP IDENTITY` on the table that carries it.
When a partition inherits its identity, that is the partitioned table at the root. The next
comparison no longer reports the identity.

A change that an identity column cannot take, such as a default, still fails: remove the identity
first.

A directive on the table decides otherwise: `replace` plans to drop the table with its identity, once
you authorize it, while `adopt` and `readdress` refuse a table that has one.

Other entry points treat such an identity in their own way:

- `dbsp plan` makes no plan: preview it with
  `dbsp apply --db <url> --schema-file <file> --schema <name> --dry-run`.
- `migratePg` refuses with `unsupported-change`.
- `comparePgDatabaseSchema` returns the change `alter_column_identity`, and `generateMigrationSQL`
  renders `DROP IDENTITY` for it. Leave the change out of the diff to keep the identity.

### Changes that need a data migration

PostgreSQL cannot change the partitioning of a table in place, and has no
statement that removes a value from an enum or moves one. The comparison reports
them as `partition_change`, `enum_value_removal` and `enum_value_order`, the last
when the labels that the database and the schema both hold are in another order.
In the SQL of `generateMigrationSQL`, a new label goes after the label that the
schema declares before it, and a first label before the first declared label the
database has; while the labels the database has are in another order, that place
follows their order in the database. When the diff contains one of these changes,
`generateMigrationSQL` and `generateDownSQL` throw `DataMigrationRequiredError`,
with the changes in `changes`. Write that migration by hand, or pass
`includeDestructive: false` to render the rest without its removals; the other
refusals, such as that of a temporal foreign key, still apply.
`dbsp apply` and `migratePg` refuse them with the same reason, except that
`dbsp apply` follows the directive of a table that the schema marks `adopt` or
`replace`, and reports its outcome. `dbsp verify` reports
them as `partition_mismatch` and `enum_value_mismatch`.

### An enum whose labels are in another order

An enum created before this check could have its labels in another order than the declared one: a label declared
first was added last. The comparison reports `enum_value_order`, and the message names the type and the order of the labels
that the database and the schema both hold, in each of them; a label added or removed by the same diff is not in
those lists. `generateMigrationSQL` throws on it; until the repair, `includeDestructive: false` renders the rest of
the diff. The repair is a data migration that replaces the type: create a type with every declared label in the
declared order, convert each column that uses the old type to it, drop the old type and rename the new one. The
example does it in one transaction, for a column with a default and an index; the index is rebuilt by the conversion,
and the default is dropped before it and set again after it:

```typescript
// doctest: real-db-only — changes a type in the database, in a transaction it rolls back
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query(`
    CREATE SCHEMA enum_repair;
    CREATE TYPE enum_repair.level AS ENUM ('medium', 'high', 'low');
    CREATE TABLE enum_repair.tasks (id integer, priority enum_repair.level DEFAULT 'medium');
    CREATE INDEX tasks_priority ON enum_repair.tasks (priority);
    INSERT INTO enum_repair.tasks VALUES (1, 'low'), (2, 'high');
  `);
  // The repair.
  await client.query(`
    CREATE TYPE enum_repair.level_ordered AS ENUM ('low', 'medium', 'high');
    ALTER TABLE enum_repair.tasks ALTER COLUMN priority DROP DEFAULT;
    ALTER TABLE enum_repair.tasks
      ALTER COLUMN priority TYPE enum_repair.level_ordered USING priority::text::enum_repair.level_ordered;
    ALTER TABLE enum_repair.tasks ALTER COLUMN priority SET DEFAULT 'medium';
    DROP TYPE enum_repair.level;
    ALTER TYPE enum_repair.level_ordered RENAME TO level;
  `);
  const { rows: [labels] } = await client.query(
    'SELECT enum_range(NULL::enum_repair.level)::text AS labels',
  );
  expect(labels).toEqual({ labels: '{low,medium,high}' });
  const { rows } = await client.query(
    'SELECT id, priority::text AS label FROM enum_repair.tasks ORDER BY priority',
  );
  expect(rows).toEqual([
    { id: 1, label: 'low' },
    { id: 2, label: 'high' },
  ]);
  const { rows: [added] } = await client.query(
    'INSERT INTO enum_repair.tasks (id) VALUES (3) RETURNING priority::text AS priority',
  );
  expect(added).toEqual({ priority: 'medium' });
  const { rows: indexes } = await client.query(
    "SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = 'enum_repair'",
  );
  expect(indexes).toEqual([
    { indexdef: 'CREATE INDEX tasks_priority ON enum_repair.tasks USING btree (priority)' },
  ]);
} finally {
  try {
    await client.query('ROLLBACK');
    const { rows: [left] } = await client.query(
      "SELECT to_regnamespace('enum_repair') IS NULL AS rolled_back",
    );
    expect(left).toEqual({ rolled_back: true });
  } finally {
    client.release();
    await pool.end();
  }
}
```

The example covers that case only. Each of these needs its own steps, and the list is not complete:

- a new type has the default privileges: give it the owner and privileges of the old one;
- PostgreSQL refuses the conversion while a default, a `CHECK` or the predicate of a partial index names a label of
  the old type, and while a view reads the column;
- a column of an array of the type needs a cast to the new array type, not to the new type;
- a column in a partition key cannot change type in place;
- a label that the schema no longer declares and that rows still hold has no place in the new type: decide what
  those rows become before the conversion.

The conversion rewrites the table under an `ACCESS EXCLUSIVE` lock.

### Partitions

A partition is removed only when the plan removes all its ancestors too. A live
partition that the schema does not declare, under a parent that stays, is left
alone: the comparison reports `undeclared_partition`, which renders no SQL, and
`dbsp verify` reports it with severity `info`.

When the schema declares a partitioned table and its partitions, the plan treats their
changes together:

- **Column added, removed, or given another type or collation.** A partition has the
  columns of its parent, so the change of the parent reaches every partition, even one
  that the schema declares differently. The same change on a partition is left out of the
  plan. A different one stays in it, and PostgreSQL refuses it: declare the column the
  same way on both.
- **Index, primary key, `UNIQUE`, `CHECK`, foreign key, `NOT NULL`.** The plan has one
  statement per table. It adds them to the partitions first, so that PostgreSQL attaches
  them to those of the parent, and removes them from the parent first. A foreign key that
  a partition adds comes after its parent's when the two differ, or when it takes the
  name of one that the parent replaces.
- **Primary key left out on a partition.** A partition can have its primary key through
  an ancestor in its partition tree. Declared without a key, it is no
  difference while the table that owns the key is declared in the same schema and keeps it. When
  that table removes or replaces its key, the plan also names the partition's, so
  that DOWN restores it under its name; a partition that the schema does not declare gets a
  name from PostgreSQL. Adoption compares one table at a time, so there the partition must
  declare its key.
- **Default.** A default belongs to each table. The one of the parent is set with
  `ALTER TABLE ONLY`, and each partition keeps its own until the schema declares another.
  A partition that the schema does not declare then keeps its old default too: a row
  inserted through the parent takes the default of the parent, and only a row inserted
  directly into that partition takes the old one. When the schema declares none of the
  partitions, the new default of the parent goes to all of them.

A foreign key that a partition has through its parent counts for the same one declared on
the partition. Identity columns are compared table by table.

When the parent loses an index or a constraint that a partition has only through it, and
the schema still declares it on the partition, the next comparison plans it there. A
foreign key is planned at once. A
[`UNIQUE` constraint over several columns](/guide/schema#unique-constraints-over-several-columns)
stays on the parent instead, and the comparison reports it, until no partition declares it.

A removal that involves partitions locks the tables first. The role that runs it
needs the right to lock them, for example as their owner: owning only the schema is
not enough.

A plan never detaches a partition. When it removes a parent and the schema still
declares one of its partitions, or a partition is in another schema, the drop is
refused and names it. To keep that partition, detach it, then compare again:

```sql
ALTER TABLE "hr"."events" DETACH PARTITION "hr"."events_2024";
```

PostgreSQL refuses the detach with `23503` while a foreign key that references the
parent uses rows of the partition. Drop that foreign key first.

A `DROP TABLE` that may concern a partition or a partitioned table is a `DO` block.
It locks the tables, reads their partitions and ancestors, and either raises
`2BP01` or drops them.

### Enums

Before it drops an enum, the migration converts each column that the schema
declares and that still uses it: it drops the live default, converts the column
once to its declared type and collation, then sets the declared default. A column
of a table that the schema does not declare, or a column still declared with the
enum, is not converted, and PostgreSQL then refuses to drop the type. The
exception is a child table that inherits the column (`INHERITS`): PostgreSQL
converts it with its parent.

On a partitioned table, the conversion runs on the parent and reaches every
partition, but it does not change the default of a partition. If a partition has a
default of that enum, which it also has when it copied the parent's at creation,
PostgreSQL refuses to drop the type and names the partition. Remove
that default before the migration, and set the one you want afterwards:

```sql
ALTER TABLE "hr"."events_2024" ALTER COLUMN "status" DROP DEFAULT;
```

### Type names

Generated DDL names the schema of every managed enum, and of every column type
whose schema the model carries outside `pg_catalog`, `public` included. The
session's `search_path` does not choose those types:

```sql
CREATE TYPE "public"."shade" AS ENUM ('red', 'blue');
CREATE TABLE "public"."paints" (
  "color" "public".shade NOT NULL
);
DROP TYPE "public"."shade";
```

A type name authored without a schema (`dbType: 'shade'`) is written as authored,
and PostgreSQL resolves it through the `search_path`, even when the model also
declares an enum of that name. The SQL carries no durable identity binding to the
original comparison.

### Undoing a migration

`generateDownSQL(diff)` renders the statements that undo the migration of the same
diff:

```sql
-- UP added the column "badge" and removed the enum "shade"
ALTER TABLE "hr"."employees" DROP COLUMN "badge";
CREATE TYPE "hr"."shade" AS ENUM ('red', 'blue');
```

**DOWN undoes an UP that succeeded, and the database model of the diff must
describe the database.** If that model omits an extension that already exists, UP
succeeds without creating it, and DOWN then removes the existing one. If it omits a
table that already exists, UP fails: do not run DOWN, it could remove that table.

On SQLite there is no such function: migrate to the former schema, as the README of `@dbsp/adapter-sqlite` shows in
[Go back to the previous schema](https://github.com/oorabona/db-semantic-planner/blob/main/packages/adapter-sqlite/README.md#go-back-to-the-previous-schema).

DOWN does not restore everything:

- The values of a removed column or table are lost.
- After an enum removal, DOWN creates the type again, but the columns that used it
  keep the type that UP gave them. They also keep the default, unless the diff
  changes it: DOWN then sets the old one. DOWN fails when the diff also
  changes the type of such a column explicitly (#1817).
- An object that needs a column or a table removed by the same migration is not created
  again: a primary key, a UNIQUE or CHECK constraint, an index, or a foreign key, also one that
  refers to the removed column or table. DOWN has a `-- WARNING: Cannot reverse …` line in its
  place that names what is missing, and its other statements run. A CHECK constraint of a model
  that was not read from a database is the exception: DOWN writes it, and fails when it reads a
  removed column. The line stands for a statement that DOWN would have written: what PostgreSQL removed
  with the column and the migration did not list, such as the UNIQUE constraint of that column, has no line.
- An index or a foreign key that needs a column which a partition loses through its parent can still
  make DOWN stop, when the comparison does not list this loss: for example a foreign key to a partition
  that the schema does not declare.
- DOWN writes a removed foreign key again when its columns and the ones it refers to are there.
  PostgreSQL refuses it when the migration changed the key that it refers to, for example the columns
  of a UNIQUE constraint.
- A policy that reads a removed column makes DOWN fail at its `CREATE POLICY`. DOWN stops on
  purpose: without the policy, the table could show more rows than before the migration. Run DOWN
  in one transaction, and write the policies of that table yourself.
- A key that the schema keeps, and whose `INCLUDE` lost a column in the migration, stays
  [as UP added it](#a-removed-column-in-the-include-of-a-key). DOWN says so in a `-- WARNING: …` line.
- A primary key or a UNIQUE constraint on one column comes back without its storage
  parameters, such as `fillfactor`, and without its tablespace.
- DOWN refuses to remove a table that has partitions the same DOWN does not remove,
  or that is itself a partition of a table that stays.

### A removed column in the `INCLUDE` of a key

PostgreSQL removes a key with any column of its `INCLUDE`. When the schema keeps the key and not the
column, the migration adds the key again after the removal, without that column:

```sql
-- The database has CONSTRAINT "employees_id" PRIMARY KEY ("id") INCLUDE ("badge"), and the schema has no "badge"
ALTER TABLE "hr"."employees" DROP COLUMN "badge";
ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_id" PRIMARY KEY ("id");
```

The key keeps its name, `DEFERRABLE`, `NULLS NOT DISTINCT`, the other columns of its `INCLUDE` and, for a primary key,
`WITHOUT OVERLAPS`. A temporal UNIQUE constraint is not added again. The index of the key is a new
one: it has the default storage parameters, such as `fillfactor`, and the default tablespace. It is no longer the
replica identity of the table. If the table used it with `REPLICA IDENTITY USING INDEX`, run
`ALTER TABLE … REPLICA IDENTITY USING INDEX …` after the migration: until then, PostgreSQL refuses updates and deletes
when the table is in a publication that has them.

A constraint over several columns gets its declared definition, also when a unique index stood for it. A UNIQUE
constraint on one column is not added again when another one of this column stays, with the same treatment of
`NULL` and the same `DEFERRABLE`.

Run the migration in one transaction: between the two statements, the table accepts duplicates. When a foreign key uses the key,
PostgreSQL refuses to remove the column: drop the foreign key first.

On a partitioned table, the migration adds the key of the parent again, and PostgreSQL makes the copies on the partitions,
which can get new names. A key that only a partition has is not added again: when the schema declares it, the SQL has a
`-- WARNING` line with the statement to run after the migration. When a partition also gets a new key on the columns of
the parent's, use two migrations: in one, PostgreSQL can refuse the new key.

`dbsp apply` and `migratePg` do not remove such a column. They refuse it and change nothing.

## Keys and foreign keys

`plan` refuses a change that removes or replaces a unique index, a primary key
or a unique constraint when a foreign key in the compared schema
references the same columns, and so does `generateMigrationSQL` with
`includeDestructive`. dbsp does not know which key backs that foreign key (#1869):
drop it, change the key and recreate it in a reviewed manual migration, then
plan again. The schema comparison still reports the change, with the foreign
keys in `meta.referencedBy`.

The comparison matches a foreign key by its columns and the key it references. It compares its actions, the columns
that `ON DELETE` changes, its match type, when it is checked, and whether it is enforced and valid. The change names each
attribute that differs with both values, such as `MATCH FULL → MATCH SIMPLE`.

SQL rendered from `comparePgDatabaseSchema` drops, alters, replaces or validates a
foreign key under the name PostgreSQL holds for it at the comparison, whatever name the schema declares. Compare
again after another migration has run: the SQL carries no identity of the
constraint. A model built from an introspection keeps that name too; without
one, the SQL uses the declared or derived name. The database side of a
comparison must describe the database, the names of its foreign keys included.

A name declared with [`ref(…, { name })`](/guide/schema#foreign-key-attributes) counts too:

- A foreign key that the database lacks is added under its declared name. Without one, the
  name is `fk_<table>_<columns>`.
- A foreign key that has another name in the database gives a `foreign_key_name_mismatch`
  change. It renders no SQL. Its details, and those of `dbsp verify`, give the statement to run:
  `ALTER TABLE … RENAME CONSTRAINT … TO …`. When another constraint of the table has the
  declared name, or the names of the table were not read, they say what to check instead.
- When another constraint of the table has the name of a foreign key to add, a
  `foreign_key_name_taken` change replaces the addition and renders no SQL. Rename or remove the
  other constraint, then compare again. `dbsp apply` and `migratePg` refuse this change. A partition
  can give it too when its parent gets, in the same migration, another foreign key of that name.
- Several foreign keys of a table can have the same columns and the same reference. The comparison then
  takes an ordinary one before a temporal one, and among them the one that has the declared name.
  When none has it, keys that are alike are interchangeable. Keys that differ give a
  `foreign_key_ambiguous` change, which renders no SQL: its details name the keys, say what differs, and give the
  statements that rename one of them when the declared name is free. `dbsp apply` and `migratePg` refuse this change.
- A partition has the foreign keys of its parent, each under a name of its own. Among them, the one whose
  definition is the declared one is compared. When the parent's is
  replaced, a comparison made after that migration reports the name that differs on the partition.
- A foreign key declared without a name matches whatever its name is. So does one of a schema
  built from an introspection, whose names are not declarations. Its names only choose, as a declared
  name does, between several foreign keys on the same columns.

- Another action, column list or match type replaces the constraint in one
  statement, `ALTER TABLE … DROP CONSTRAINT …, ADD CONSTRAINT …`. If rows break
  the new definition, the statement fails and the old constraint stays.
- When nothing else requires that replacement, another timing, or a foreign key
  declared `notEnforced`, changes the constraint in place with `ALTER CONSTRAINT`,
  and a `NOT VALID` foreign key declared valid is validated in place.
- An ordinary foreign key that is `NOT ENFORCED` in the database and declared enforced gives
  no SQL: the change is a diagnostic with the statement to run.
- A change is destructive, so `includeDestructive: false` leaves it out, when the
  foreign key loses `MATCH FULL`, its enforcement or its validation, or when
  `generateDownSQL` cannot restore it.
  `generateDownSQL` applies the same rule to its own statements.
- `generateDownSQL` restores the live definition of an altered, replaced or
  removed foreign key, under its name. It gives a `-- WARNING: Cannot reverse …`
  comment instead when it lacks a part of that definition or when dbsp refuses an
  identifier in it, and for a validation: the foreign key stays valid. If rows
  written in between break a foreign key that DOWN enforces again, PostgreSQL
  refuses the statement and the foreign key keeps its state.
- On a partitioned table, DOWN restores the foreign key of the parent only. If the
  new one equals a foreign key that a partition already had of its own, PostgreSQL
  merges the two, and DOWN does not bring the partition's own back. A partition
  validated while its parent was `NOT VALID` is `NOT VALID` after DOWN: validate it again.
- When the parent's new foreign key and one that a partition already had differ only in
  the columns that `ON DELETE` changes, PostgreSQL merges them too, and applies the
  parent's columns. Compare again after the migration: the comparison then adds the
  partition's own foreign key.
- A schema cannot declare a temporal foreign key (`PERIOD`). The comparison
  reports one that no declaration matches, on a table the schema declares, as
  `undeclared_temporal_foreign_key`, without SQL, and never plans its removal; removing its table or its columns
  removes it. To remove its columns and what they reference, run two migrations, its own columns first:
  in one, PostgreSQL can refuse the order of the statements with the error `2BP01`,
  `cannot drop table … because other objects depend on it` or
  `cannot drop column … of table … because other objects depend on it`. When a declaration matches it and no
  ordinary foreign key, both renderers throw.
- A primary key, or a UNIQUE constraint on one column, can have options that a schema cannot declare
  (`DEFERRABLE`, `INCLUDE`, `NULLS NOT DISTINCT`, `WITHOUT OVERLAPS`). When both sides have the key, the comparison
  reports the options that differ as `key_option_mismatch`. That change renders no SQL, and `dbsp apply` and
  `migratePg` ignore it.
- `dbsp apply` refuses to remove or replace a foreign key and names it: run a
  reviewed manual migration for it.
