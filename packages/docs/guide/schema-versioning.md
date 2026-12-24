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
declares an enum of that name. Write `dbType: 'public.shade'` to choose the type
when another schema of the `search_path` holds a `shade`. The SQL carries no durable identity binding to the
original comparison. `CASCADE` can remove dependent objects outside the compared
schema.

`plan` refuses a change that removes or replaces a unique index, a primary key
or a column's unique constraint when a foreign key in the compared schema
references the same columns, and so does `generateMigrationSQL` with
`includeDestructive`. dbsp does not know which key backs that foreign key (#319):
drop it, change the key and recreate it in a reviewed manual migration, then
plan again. The schema comparison still reports the change, with the foreign
keys in `meta.referencedBy`.

SQL rendered from `comparePgDatabaseSchema` drops, replaces or validates a
foreign key under the name PostgreSQL holds for it at the comparison. Compare
again after another migration has run: the SQL carries no identity of the
constraint. A model built from an introspection keeps that name too; without
one, the SQL uses the declared or derived name.

- `generateDownSQL` restores a removed or replaced foreign key with its name,
  columns, actions, deferrability and validity, and `NOT ENFORCED` for a removed
  one. When dbsp cannot render its definition (`MATCH FULL`,
  `ON DELETE SET NULL (column)`, a removed `PERIOD` one, or an identifier dbsp
  refuses), or the comparison had only its name, the output holds a
  `-- WARNING: Cannot reverse …` comment instead, and the change is destructive.
- A replacement that turns a validated foreign key into a `NOT VALID` one is
  destructive too, so `includeDestructive: false` leaves it out.
- A replacement keeps a live `DEFERRABLE INITIALLY IMMEDIATE`, which a schema
  cannot declare, unless the schema declares `deferred: true`.
- Both renderers throw on a change of the actions or deferrability of a `PERIOD`
  foreign key.
- `dbsp apply` refuses to remove or replace a foreign key and names it: run a
  reviewed manual migration for it.
