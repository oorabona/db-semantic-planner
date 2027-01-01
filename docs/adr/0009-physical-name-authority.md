# ADR 0009: The PostgreSQL Physical Name Authority

## Status

Accepted (2026-09-30). It records the decision on #784, which also settles #762 and #318. "Deliveries" gives
the state of each part.

The current startup entry `migratePg(pool, program, options)` admits one physical model
from the program. See the [startup migration guide](https://oorabona.github.io/db-semantic-planner/guide/migrate).

## Context

A logical model reaches PostgreSQL through many independent identifier transformations: DDL generation,
schema comparison, migration SQL, converge, declaration binding and query compilation each apply the naming
plugin, derive some names themselves, or receive names that are already physical. One declared object can
therefore get more than one physical name. Measured on one `dbCasing: 'snake_case'` model before this
decision:

- `generateDDL` names a primary key `pk_userProfile` and a foreign key `fk_userProfile_ownerId`, and leaves an
  explicit index name unmapped, while `compareSchemata` and `generateMigrationSQL` produce `pk_user_profile`,
  `fk_user_profile_owner_id` and the mapped index name.
- Two tables `userProfile` and `user_profile` give two `CREATE TABLE "user_profile"` in `generateDDL` and one
  `create_table` in the comparison, which folds them (#784).
- The comparison's table normalisation drops `policies`, `rlsEnabled` and the table comment whenever `dbCasing`
  is passed, `'preserve'` included.

The naming plugin is idempotent but not injective (`userProfile`, `user_profile` and `UserProfile` all map to
`user_profile`) and not reversible. PostgreSQL places tables, indexes and sequences in one per-schema namespace
(`pg_class`), table row types and enums in another (`pg_type`, each with an implicit `_name` array type), and
columns, constraints and policies in per-table namespaces; it truncates identifiers to 63 bytes. An introspected
model is already physical, and mapping it again is wrong.

## Decision

The PostgreSQL adapter owns one immutable physical model, `PgPhysicalModel`, built once by
`createPgPhysicalModel` from either a logical model (with the target schema and one naming choice) or an
introspected physical model (with the target schema and no naming). Logical names are mapped exactly once;
physical input is never mapped. Every PostgreSQL schema consumer of a declared object — DDL generation, schema
comparison and migration SQL, live comparison and converge, and declaration binding — takes this value. Model-backed
query compilation resolves declared names through it as well; queries still name tables and columns by their
logical names (#762).

The model records the physical name of every table, column, index (explicit, default and automatic
foreign-key), primary-key, foreign-key, CHECK and column-unique constraint, standalone sequence and enum. A policy
has no logical name: its declaration gives the name of the database, as the one of a UNIQUE constraint over several
columns does, so the model does not map it and has no record of it.
Derived names are composed from already-physical parts with one template each (`pk_<table>`,
`fk_<table>_<columns>`, `idx_<table>_<columns>`), and the 63-byte rule is applied to every mapped and derived
name. Names PostgreSQL chooses itself — the sequence behind a serial column (`<table>_<column>_seq`) and the
index behind an unnamed column `UNIQUE` (`<table>_<column>_key`) — are predicted with PostgreSQL's rule and
claimed, not rewritten; dbsp finds those sequences through `pg_depend`, never by name. A model built from an
introspected catalog records only the names its IR carries and predicts none: the catalog's own constraint, index and
sequence names are whatever PostgreSQL holds, and PostgreSQL already keeps them collision-free.

The model checks every claim in its PostgreSQL namespace when it is built: `pg_class` and `pg_type` (row types and
implicit array types included) per effective schema, and columns and constraints per table. Two policies with one
name on a table are refused when the declaration is checked. A collision
refuses the model with `PgPhysicalNameCollisionError`, naming the namespace, the physical name and both logical origins,
unless one of the names is the predicted name of a primary key or of a column `UNIQUE`. The name that a schema declares
for a primary key is not a prediction.

The name of an unnamed primary key or of an unnamed column `UNIQUE` is a prediction, not a fact about an existing database: the
real one can differ, and another object can have the predicted name (#1881). A collision with such a name is kept with the
model, and refused by what creates the constraint: DDL generation, and a comparison that creates its table, adds the
primary key or makes the column unique. An added `UNIQUE` column is not refused: PostgreSQL chooses a name that is free at
that statement, and dbsp does not predict it. The inventory has no predicted name that another constraint of the table
has in the model, before or after `dbCasing`: such a name could lead `ON CONFLICT` to that constraint. The model does
not say the real name of a `UNIQUE` constraint of one column, so such a constraint can still have the name predicted for
another column (#2077).

`@dbsp/types` owns the dialect-neutral part: an immutable logical-address-to-physical-name inventory and the
generic duplicate rule (tables per schema, columns per table). The adapter uses the inventory while it builds
the physical model; core's declaration binding takes no naming strategy and binds the already-physical names the
model carries, primary-key, foreign-key and automatic-index names included. Everything PostgreSQL-specific stays
in the adapter.

Expression text — CHECK expressions, index predicates and expressions, policy `USING`/`WITH CHECK`, SQL column
defaults — is physical SQL: it names database columns, and `dbCasing` never maps identifiers inside it (#318,
option a). The DDL renderer may still trim and wrap a CHECK clause and re-escape engine-canonical literals. Enum names keep their existing physical
meaning. Query-local aliases (CTE columns, relation aliases, `RETURNING` labels) are compiler-local, not model
names, and are handled with the query compiler (#762).

Public exports with PostgreSQL-specific semantics carry the `Pg` prefix; the neutral contract in `@dbsp/types`
and internal symbols do not (#860 tracks the convention for the existing exports).

## Consequences

- This is a breaking release with no compatibility layer: the model-taking APIs take a `PgPhysicalModel`, the
  per-call naming options move to its construction, and persisted plans and manifests built before it must be
  regenerated. The squash commit of #784 lists the changed signatures in its `BREAKING CHANGE` footer, which
  release-please carries into the release notes.
- A table, column, index, CHECK, enum or standalone sequence whose desired physical name changes is drift; dbsp
  never renames it automatically. Primary-key, foreign-key and column-`UNIQUE` constraint names are not compared:
  the comparison matches those constraints by their columns (a foreign key also by its reference), as it did before
  this decision.
- A model where two declared names collide is refused before any SQL is rendered, any connection is made, or any ledger
  row is written. A creation that a collision with a predicted name forbids is refused before any SQL of the
  schema is rendered. A comparison with a database has read it by then, and `migratePg()` may have created the ledger
  that `initialize` asks for.
- The table physicalisation is exhaustive: adding a field to `TableIR` without classifying it fails the type
  check, so a field cannot be silently dropped again.

## Deliveries

1. Physical model, namespace verdict, neutral inventory, and the closed DDL, comparison, migration, live
   comparison, converge, declaration and CLI entry points (#784): shipped in `662d66f6` (#784).
2. Model-backed query compilation on the physical model, query-local aliases and the `orm.tables` runtime
   helpers (#762): shipped in `1b3c3838` (#762).
3. Expression text documented as physical SQL (#318): shipped with #318.
