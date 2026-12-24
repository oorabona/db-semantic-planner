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

For a whole-enum removal in the schema diff, `generateMigrationSQL` renders
casts to `text` or `text[]` for recognized references in the compared schema,
followed by a strict `DROP TYPE … CASCADE`. If execution reaches the drop at an
empty address, PostgreSQL reports a missing type. Enum label-removal diagnostics
still render `DROP TYPE IF EXISTS … CASCADE` (#1655). A guarded drop can skip a
target removed by an earlier cascade when the statement's other references
still resolve. Forward identity removal reports an error when the addressed
column has no identity.

Generated DDL names the schema of every managed enum, and of every column type
whose schema the model carries outside `pg_catalog`, `public` included. The
session's `search_path` does not choose those types:

```sql
CREATE TYPE "public"."shade" AS ENUM ('red', 'blue');
CREATE TABLE "public"."paints" (
  "color" "public".shade NOT NULL
);
DROP TYPE "public"."shade" CASCADE;
```

A type name authored without a schema (`dbType: 'shade'`) is written as authored,
and PostgreSQL resolves it through the `search_path`, even when the model also
declares an enum of that name. The SQL carries no durable identity binding to the
original comparison. `CASCADE` can remove dependent objects outside the compared
schema.

`plan` refuses a change that removes or replaces a unique index, a primary key
or a column's unique constraint when a foreign key in the compared schema
references the same columns, and so does `generateMigrationSQL` with
`includeDestructive`. dbsp does not know which key backs that foreign key (#319):
drop it, change the key and recreate it in a reviewed manual migration, then
plan again. The schema comparison still reports the change, with the foreign
keys in `meta.referencedBy`.

The comparison matches a foreign key by its columns and the key it references. It compares its actions, the columns
that `ON DELETE` changes, its match type, when it is checked, and whether it is enforced and valid. The change names each
attribute that differs with both values, such as `MATCH FULL → MATCH SIMPLE`.

SQL rendered from `comparePgDatabaseSchema` drops, alters, replaces or validates a
foreign key under the name PostgreSQL holds for it at the comparison, whatever name the schema declares, and the
comparison does not report that the names differ. Compare
again after another migration has run: the SQL carries no identity of the
constraint. A model built from an introspection keeps that name too; without
one, the SQL uses the declared or derived name. The database side of a
comparison must describe the database, the names of its foreign keys included.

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
- A schema cannot declare a temporal foreign key (`PERIOD`). The comparison
  reports one that no declaration matches, on a table the schema declares, as
  `undeclared_temporal_foreign_key`, without SQL, and never plans its removal; removing its table or its columns
  removes it. When a declaration matches it and no
  ordinary foreign key, both renderers throw.
- `dbsp apply` refuses to remove or replace a foreign key and names it: run a
  reviewed manual migration for it.
