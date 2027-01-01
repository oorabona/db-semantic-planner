---
title: Startup Migration
---

<a id="how-to-converge-a-schema-at-application-start"></a>

# Migrate a schema at application start

`migratePg` applies supported schema changes your declared model needs to a PostgreSQL schema, from inside
your application, at every start, with no plan to review. It also records the indexes it manages
and drops one of them once the model stops declaring it. It compares the tables, sequences and
enums the model declares. Changes it does not apply unattended are refused while
planning; plan those with
`dbsp plan` and `dbsp apply`. The decision and its limits are recorded in
[ADR 0007](https://github.com/oorabona/db-semantic-planner/blob/main/docs/adr/0007-startup-convergence.md).

The program carries the physical model, external indexes, application steps and startup policies.
Run options choose the mode, initialization and approvals for one invocation. The physical model
supplies the target schema and naming for the whole call. Use `createPgPhysicalModel` from the
same adapter instance as `migratePg` so the migration can keep the factory's index allocation.
The model's collection views expose reads such as `get`, `has`, and `entries`, but are ordinary
objects rather than native `Map` or `Set` instances. To make a mutable copy of a map view, use
`new Map(view.entries())`.

## When

- Your application owns its schema and must create it on a fresh install.
- A new version adds tables, or columns that are nullable or NOT NULL with a literal default.
- A new version makes a managed column nullable.
- An earlier version created the tables outside dbsp, and you want dbsp to manage them from now on.

## The startup sequence

1. **Create the schema** you converge (`CREATE SCHEMA`); converge never creates it.
2. **At every start:** build a `PgPhysicalModel` for the target schema, then call
   `migratePg(pool, { physical }, { initialize })`. When the schema has no
   ledger, `initialize` decides what happens:
   - `'never'` (the default): refuse `ledger-absent`.
   - `'pristine'`: create the `dbsp_meta` schema, the transition journal and the schema's ledger,
     unless a declared table or sequence already exists in the schema, which refuses
     `initialization-refused`.
   - `'adopt-existing'`: create them whatever the schema holds.

   The role that converges then owns the ledger, so it needs `CREATE` on the database for
   `dbsp_meta`, and every later call must run as that role. `initialize` never archives or replaces a
   ledger that exists: an incompatible schema ledger is refused `incompatible-ledger`, and a
   `dbsp_meta` ledger whose identity no longer matches the database (a restored or cloned database)
   is refused `initialization-refused`; reinitialize those explicitly with `runPgReinitializePreflight`. When several instances start
   together, one converges and the others get `busy`: retry `busy` after a delay, or converge from a
   single instance. To prepare the ledger in a separate setup step instead, run
   `runPgReinitializePreflight` once and keep `initialize: 'never'`; it must run as the same role as
   every later `migratePg` call, since the ledger's owner is the only role converge admits.

3. **After converge, from a single instance:** create or repair the indexes you manage yourself (see
   [External indexes](#external-indexes)). The ledger lock is released when `migratePg` returns, so
   it does not serialize this step.

The migration ledger supports PostgreSQL 15 through 18. PostgreSQL 19 support is pending.
[Supported PostgreSQL versions](./production.md#supported-postgresql-versions)

```typescript
// doctest: real-db-only — initializes and converges a real schema
import { migratePg, createPgPhysicalModel } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

const app = schema({
  settings: {
    id: { type: 'integer', primaryKey: true },
    name: 'string',
  },
});

await pool.query('CREATE SCHEMA IF NOT EXISTS converge_guide');

// At every start: 'applied' the first time, 'no-drift' afterwards.
const physical = createPgPhysicalModel({
	mode: 'logical', model: app.model, schema: 'converge_guide',
});
const result = await migratePg(pool, { physical }, {
  mode: 'apply',
  initialize: 'pristine',
});
if (result.kind !== 'applied' && result.kind !== 'no-drift') {
  throw new Error(`unexpected converge result ${result.kind}`);
}
```

## From the command line

`dbsp migrate` runs the same convergence from a schema file, for a deployment step that runs before
the application starts:

```bash
dbsp preflight --reinitialize --db "$DATABASE_URL" --schema-file ./schema.ts --scope app --out ./adoption.json
dbsp migrate ./schema.ts --db "$DATABASE_URL" --schema app
```

`dbsp migrate` passes no `initialize`, so the preflight shown above must run once per schema before
it, as the role `dbsp migrate` uses. `dbsp migrate` reads `dbCasing` from the
schema file, takes each external index as `--external-index <model-table>:<index>` (the same naming as
`externalIndexes` below), and prints the result
or refusal below as its outcome, with an exit code `dbsp migrate --help` lists (`no-drift` and
`applied` exit 0). A `recovery-required` refusal lists the run ids to pass to `dbsp reconcile`, the
runs still executing, and the execution ids no dbsp command resolves, whose owner its detail names.

## PostgreSQL client ownership

`migratePg` discards its pool checkouts, including initialization and check or apply
that reports no drift. A pool checkout used for a rollback-only scratch scope, such as a
temporary proof during `comparePgDatabaseSchema`, is also discarded. A PostgreSQL event
trigger can leave settings changed after DDL commits or leave a session advisory lock
held after scratch DDL rolls back. Configure session defaults when the pool opens each
connection.

This rule applies to the application's PostgreSQL client. If a transaction pooler sits
between the application and PostgreSQL, the pooler controls when the server session is
reused and what happens to its session state.

When you supply a checked-out client to an API that accepts one, you own its lifetime.
The adapter leaves that client with you. Event triggers may have changed its session,
so check or clean up that state before reusing the client.

## Appending journal events

After persisting the run and its plan, call `openPgTransitionJournalRun(executor, runId)`
from `@dbsp/adapter-pgsql`, then pass the handle to `appendIntentJournal`. The handle
uses the opening executor. If you checked out a client, wait for each append to finish
before releasing it.

The bound plan must be visible in the writing statement's PostgreSQL snapshot.
A Repeatable Read transaction can use an earlier snapshot. Concurrent manual edits
to dbsp-owned plan rows are outside this contract.

A completion or an observation is appended by the runtime of its operation, such as
`createManualSqlOperationRuntime()`. `client` is the `TransitionExecutionClient` that `apply` hands
to the runtime, not a client of your pool. Give the metadata of the run, as `readTransitionJournal`
returns them:

- `writeCompletionJournal(client, operation, record, run)`
- `writeObservedJournal(client, journal)`, with the run in `journal.intent.run`

The write is then refused when the stored metadata differ, or when the plan is no longer bound to
the run. The stored start time is compared to the millisecond with the one you give, then to the
microsecond with the one read when the append opened the run. A replacement that passes this
comparison is not told apart from your run.

Without the run, the event is appended by run ID alone. The write requires that the run holding this
ID has a plan and an earlier event visible to the writing statement. It does not prove that this run
is the one you executed: if that one was rolled back and another run with the same ID already has an
event, yours is written on the other run. Pass the run to add the comparison above.

To authorize a run, open it, read what you approve, then call
`appendTransitionAuthorization(handle, record)` with that same handle. Opening the run again means
approving it again. The authorization is refused when the stored metadata differ from those opened, when the plan is no longer bound to the
run, or when the writing statement sees an event of the run. The start time is compared to the
microsecond here. The statement does not see an event that a row policy hides, or one committed
after its snapshot: a write waiting for another transaction can miss the event that transaction
commits, and so can a Repeatable Read transaction. `applyPgTransitionRun` locks the run before it
reads.

A role that appends needs `USAGE` on the schema `dbsp_meta` and these privileges:

| Table | By run ID alone | With the run, and for an intent | Authorization |
|---|---|---|---|
| `dbsp_transition_run` | `SELECT` and `UPDATE` on `run_id` | also `SELECT` on `plan_digest`, `target_context_digest`, `database_id`, `core_version`, `replayability`, `started_at` | as with the run |
| `dbsp_transition_run_plan` | `SELECT` on `run_id` | also `SELECT` on `bound_run_id` | as with the run |
| `dbsp_transition_journal` | `INSERT`, `SELECT` on `run_id` and `seq` | the same | `SELECT` on `run_id` |
| `dbsp_transition_authorization` | none | none | `INSERT`, `SELECT` on `run_id` and `seq` |

`UPDATE` is what PostgreSQL asks for to lock the row of the run; the append does not change it.

## What converge applies

Converge compares every column of a live table and its whole primary key, whatever privileges the role holds on its
columns, as `dbsp introspect`, `verify`, `plan` and `apply` do. Declare every live column, also one the role cannot read:
an adoption that leaves one out is refused, and so is a later call, unless it
[approves the removal](#removing-a-column). A table stays out of the comparison when the role
holds none of `SELECT`, `INSERT`, `UPDATE` and `REFERENCES` on it or on one of its columns, and does not have the
privileges of its owner (`pg_has_role(owner, 'USAGE')`); the checks of adoption and removal can still find it.

`getSchemaFromDb()` and `adapter.introspect()` give the columns `information_schema` shows the role, and no primary key
that it does not show whole, with a warning that names the table; `introspect()` passed `allColumns: true` reads every
column and the whole key.

- **New tables**, with the indexes, CHECK constraints, UNIQUE constraints and foreign keys declared on them, except that
  [owned CHECKs and indexes](#owned-surfaces) are left to their assertion.
- **New sequences.** A sequence is created under its physical name, the declared name mapped through
  `dbCasing` like a table's (`orderNumberSeq` becomes `order_number_seq` under `snake_case`). A raw
  `nextval(...)` default is not rewritten, so it names the physical sequence. When a live sequence
  still carries the raw declared name from an earlier version and the physical one does not exist,
  converge throws before writing anything; the error message gives the schema-qualified
  `ALTER SEQUENCE … RENAME TO …` that fixes it.
- **New columns on tables dbsp already manages**, within the rules below.
- **Dropping `NOT NULL` from managed columns**, including columns identifiable from their table's
  creation or adoption record.
- **Adoption** of existing tables and standalone sequences you mark `adopt: true`, or of every
  existing declared one under `initialize: 'adopt-existing'` (see
  [Adopting an existing install](#adopting-an-existing-install)).
- **Index records** for eligible indexes at their declared names, holding the indexes' identities
  (see [Index records and removals](#index-records-and-removals)).
- **Removal of an index it manages** once the model stops declaring it.
- **Indexes on tables it manages**, only when the program sets `existingTableIndexes: 'build-in-transaction'`,
  and **foreign keys on tables it manages**, added then validated (added only when declared
  `notValid: true` or `notEnforced: true`), with the validation of a `NOT VALID` foreign key it manages once the model
  declares it valid (see
  [Indexes and foreign keys on existing tables](#indexes-and-foreign-keys-on-existing-tables)).

The supported changes to existing definitions are listed above. Converge does not add CHECK constraints
or UNIQUE constraints over several columns to a table that already exists (`dbsp apply` adds the latter),
it refuses a table with such a UNIQUE constraint that the model does not declare (`dbsp apply` removes it),
and it refuses `replace` and `readdress`, except that
an assert may change an [owned CHECK, index or column type](#owned-surfaces). Owned CHECKs and indexes
on an existing table are left to that assert. It does not create enums or extensions: those the model
uses must already exist, each extension in its declared schema. An enum's declared name is its physical PostgreSQL type name under every
`dbCasing`, the name its columns' types refer to, so declare `mood_type` to match a live `mood_type`.

- A foreign key needs its referenced columns covered by a primary key, a unique column, a declared
  UNIQUE constraint that is not deferrable, or a declared unique index that is neither partial nor on
  an expression. Between two tables the same call
  creates, for an uncovered single-column referencing key, converge creates the model's automatic
  foreign-key index (enabled by default). A primary key or a unique column on the key suppresses it, and
  so does a declared covering index: a btree index without expressions whose first column is the key,
  with no predicate or exactly `<column> IS NOT NULL`. The column is there by its database name, quoted
  or not. PostgreSQL can use that partial index for the same equality lookups on the key as a full
  one, those of a delete in the referenced table included. Another predicate, even an equivalent one,
  keeps the automatic index, and so does a partial index on a key whose type is not a PostgreSQL
  built-in type, such as a domain, an enum or a composite type. A table that already has the automatic
  index keeps it while automatic foreign-key indexes stay enabled.
  A foreign key that involves a table that already exists follows
  [Indexes and foreign keys on existing tables](#indexes-and-foreign-keys-on-existing-tables).
- A new column on a managed table is nullable without a default, or NOT NULL with a boolean,
  finite-number or string literal default (not a function call such as `now()`). A column with a
  default must use a PostgreSQL built-in base type or an enum, whether it is declared by a neutral type
  or by `originalDbType`; a range such as `daterange` is refused. A new column whose type names its schema
  (`originalDbTypeSchema`), as an enum column in a non-public schema does, is refused. Adding a
  column takes an `ACCESS EXCLUSIVE` lock on its table, bounded by a five-second `lock_timeout`.
- `DROP NOT NULL` uses the same table lock. Converge refuses columns protected by a primary key,
  an identity declaration, a replica identity index or a `NOT NULL` domain anywhere in their type
  chain. It refuses inherited `NOT NULL` constraints, changes that would reach descendant tables,
  and columns whose type is owned by an application step. A legacy adoption record without
  attribute positions can establish ownership only for columns within the recorded column count.
  If a before-DDL application step creates a descendant that the relaxation would affect,
  that step stays committed and the generated `DROP NOT NULL` is refused.

The tables a call creates and every change on them commit in one transaction: if one of them fails,
none of them remains and the next call starts again from absent tables. A sequence created by the
same call commits on its own and can remain after a failure.

Converge reads `TimeZone`, `DateStyle`, `IntervalStyle` and `search_path` on the connection that
changes your declared tables, before its first change, and puts them back, for the current
transaction, before it sends each statement that creates a declared object. If an event trigger
changes one of them after an earlier statement, a later default such as `'2026-03-01 02:00:00'` is
still interpreted with the values you configured. The comparison with the live database also creates
temporary tables, which fire the same triggers: when the database has an enabled event trigger, the
comparison puts the four settings back after each of its own temporary statements. A trigger that
fires at the start of the statement itself (`ddl_command_start`) can still change how that statement
is interpreted. Converge does not put back any other setting a trigger changes.

### Indexes and foreign keys on existing tables

These rules apply to a table converge manages under its live identity, which converge checks while it
plans; DDL another session runs after that check is outside what converge proves. They also apply to what
converge adds to a table that the same call [adopts](#adopting-an-existing-install), where a missing
index without the option below is refused `adoption-refused`. A table created or not
managed by dbsp follows its own rules above.

- **Index.** Refused `unsupported-change` (`converge refuses change create_index`) unless you pass
  `existingTableIndexes: 'build-in-transaction'` in the program. With it, converge builds the index with a plain
  `CREATE INDEX` in its own step and transaction. The build holds `SHARE` on the table until the step
  commits, so writes to the table wait for the whole build; the read-back adds
  `SHARE UPDATE EXCLUSIVE`. Both locks are waited for under the five-second `lock_timeout`. Converge
  sets no `statement_timeout` or `transaction_timeout` on the build: the server's settings for the
  session or role apply, and their expiry fails the step. A
  unique index over duplicate rows fails its step and leaves nothing behind. Still refused with the
  option: an index on a partitioned table, an index on an expression, and an index the same call would build while
  it drops another index of that table (declare the new index under its own name while keeping the
  old one, and remove the old one in a later call once the new one is built, so a failed build never
  follows a committed drop), and an index whose name another relation of the schema already holds. A changed definition of an existing index stays refused.
  An index with an expression or an operator class can be declared in another form than the one
  PostgreSQL stores, such as `lower(code)` for `lower((code)::text)`: when the two texts differ,
  PostgreSQL builds the declared index on a temporary copy of the table and the definitions are
  compared. The texts are compared when the role may not create temporary tables, when the
  transaction is read-only, or when PostgreSQL cannot build the index on the copy, as for an
  expression that names its own table (`lower(employees.code)`).
- **Foreign key on an existing table.** Planned as two steps in the same call, with no option: an
  `add_foreign_key` that adds the constraint `NOT VALID`, then a `validate_constraint` that validates
  it. The addition takes `SHARE ROW EXCLUSIVE` on both tables, briefly; while it waits for its lock,
  writers queue behind it. The validation takes `SHARE UPDATE EXCLUSIVE` on the table and `ROW SHARE`
  on the referenced table, which do not block ordinary writes. When PostgreSQL validates row by row
  instead of with one query (the role lacks `SELECT` on either table, or row-level security applies),
  it locks referenced rows `FOR KEY SHARE`, which a `DELETE` or a key update of those rows waits for.
  Every validation runs after every addition of the call. If rows break the constraint, the
  validation fails and the constraint stays `NOT VALID`, enforced for new rows: the call returns
  `partially-applied` when an earlier step of the call committed (the addition, for example), and
  refuses `execution-refused` when the validation was its only step. Fix the rows and call converge
  again, which plans the validation alone. A
  foreign key declared `notValid: true` is added and stays `NOT VALID`; one declared
  `notEnforced: true` is added and never validated.
- **Foreign key from a created table to an existing one.** One addition inside the created tables'
  transaction, rendered as declared. It holds its lock on the existing table until that transaction
  commits. A unique index the call builds on the existing table for its key runs just before that
  transaction, with the column additions it needs.
- **Admission.** A foreign key added to an existing table needs a name no constraint of that table
  already holds. The referenced table must be in the converge schema, declared, created by the call
  adopted by it, or managed. The
  referenced columns must be a primary key, a unique column, a declared UNIQUE constraint that is not
  deferrable, or a declared unique index that is neither partial nor on an expression. A single-column referencing key on an existing table needs a
  declared index on that column (a primary key or unique column on it, a declared covering index
  as described above for new tables, or any declared single-column index on it): this
  is a declared-index rule, not a promise of an index usable before the addition. On a created table
  the automatic foreign-key index also counts.
- **Partitioned tables.** An index on an existing partitioned table, a foreign key that involves an
  existing table and is on a partitioned table or a partition or references a partitioned table, and
  the validation of such a foreign key are refused `unsupported-change`. A partition can be
  referenced. A foreign key between two tables the same
  call creates keeps its rule, partitioned or not.
- **Validation of a foreign key you made `NOT VALID`.** When the model declares a foreign key valid
  and its live constraint is `NOT VALID`, converge validates it under its name in the database if dbsp
  manages a constraint of that name on that table; otherwise it refuses `unmanaged-object`.
- **Foreign key whose definition differs.** Refused `unsupported-change`, with both values of each
  attribute that differs: an action, the columns `ON DELETE` changes, the match type, the timing or an
  enforcement the model does not declare. An ordinary foreign key that is `NOT ENFORCED` in the database and
  enforced in the model is refused with the statement that repairs it alone. A temporal one (`PERIOD`) on the
  columns of a declared key is refused with both values, without a statement. An adoption is refused `adoption-refused` for the same differences; run `dbsp verify` to
  read them. Declare the attribute, which `dbsp introspect` writes for you, or change the constraint in a
  reviewed migration. This query lists the foreign keys of a database that need `match`,
  `onDeleteColumns`, `deferrable` or `notEnforced` in their declaration:

  ```sql
  SELECT c.conrelid::regclass AS table_name, c.conname AS constraint_name, pg_get_constraintdef(c.oid) AS definition
  FROM pg_constraint c
  WHERE c.contype = 'f' AND c.conparentid = 0
    AND (c.confmatchtype = 'f' OR c.confdelsetcols IS NOT NULL
      OR (c.condeferrable AND NOT c.condeferred)
      OR to_jsonb(c) ->> 'conenforced' = 'false')
  ORDER BY 1, 2;
  ```

- **Foreign key whose name is taken.** When another constraint of the table has the declared name of a
  foreign key to add, the call is refused `unsupported-change` and changes nothing. Rename or remove that
  constraint, then run the call again.
- **Foreign key that could be several.** When several foreign keys have the columns and the reference of the
  declared one, none has its name and they differ, the call is refused `unsupported-change` too, or
  `adoption-refused` when it adopts the table. Rename the right one to the declared name.
- **Foreign key that is not a change.** Converge ignores the name of a foreign key that is not the
  declared one, and applies or refuses its other differences as usual. `dbsp verify`
  [reports the name](/guide/schema-versioning#keys-and-foreign-keys). It also ignores a temporal foreign key (`PERIOD`) that the model does not declare.
- **Order.** Steps keep their order otherwise, so a plan without such a dependency is unchanged.

### Index records and removals

Converge drops only an index it can prove it manages: one with its own ledger record whose recorded
identity is the live index's OID.

- **Records.** An index converge creates is recorded when it is created. When converge adopts a table,
  it records eligible indexes found at their declared names in the same call. On an already managed
  table, converge backfills missing records for eligible indexes on the next call. A declared index
  at a free name with no prior record can be satisfied by an equivalent automatic foreign-key
  lookup. That lookup must be unattached, back no constraint, and belong to an ordinary table
  outside a partition hierarchy. It stays at its live address, and converge writes no index record
  at the missing name. To be eligible for a record, an index must be valid and pass a definition
  proof. PostgreSQL builds a scratch copy of the declared index on a temporary copy of the table.
  The two indexes must agree on structure, predicate, collations, operator classes and their
  parameters. Converge excludes indexes owned by an assert's `owns` from recording.
- **Hidden definition differences.** The schema comparison does not see a key's collation, which of
  two operator classes of the same name an index uses, or an operator class's parameters (such as
  `siglen`). The definition proof does. Converge refuses `unsupported-change` when the live index of a
  declared name is valid, is not owned by an assert, sits on a table converge manages or is adopting
  in the same call, and differs from its declaration only in those properties. This covers an index
  with no ledger record at its address and, in apply only, a stale record (see
  [Concurrent reindex](#concurrent-reindex)). The way out is to recreate the
  index as declared. An assert's `owns` (an API option, with the admission rules of
  [Owned surfaces](#owned-surfaces)) excludes an index from this check. An index that also differs in
  something else the comparison does not see, such as a key's sort order
  ([#1172](https://github.com/oorabona/db-semantic-planner/issues/1172)), is outside this refusal: an
  index without a record proceeds as if it matched.
- **Removals.** An index the model no longer declares is dropped when its record matches the live
  index. An index adopted before index records existed, and still named in its table's recorded
  adoption declaration, is recorded and then dropped in the same call when its live definition still
  matches that recorded entry. Each record and each removal runs in its own transaction, under a
  five-second `lock_timeout`, holding the parent table's lock (`ACCESS SHARE` to record,
  `ACCESS EXCLUSIVE` to drop). A failure or a lock timeout rolls the whole transaction back and leaves
  no ledger record or reservation; the next call retries.
- **Upgrading.** If the first check after you upgrade finds eligible indexes at their declared names that
  need backfill, it reports `adopt_index` steps (`would-apply`). If your application refuses to
  start on `would-apply`, run your `migratePg` apply once after upgrading.
- **Identity bound.** A backfill proves an index by its name and its definition, not by an OID the
  ledger already held: the model's definition for a declared index, or its table's recorded adoption
  entry for an index being removed. An index that someone dropped and recreated with the same name
  and definition before its backfill is therefore recorded, and a later removal drops it. Dropping an
  index loses no data.
- **Rename bound.** A record names the index as converge observed it. A concurrent
  `ALTER INDEX … RENAME` or `DROP INDEX CONCURRENTLY` is not prevented. One that lands while the
  record's transaction runs makes that record refuse and roll back. One that lands after the record
  commits leaves it under the old name: a later removal of the renamed index finds no record at its new
  name and refuses, and after a concurrent drop the next call treats a declared index as dropped by
  hand and an undeclared one as gone. Converge drops nothing in either case.
- **Privileges.** The definition proof creates a temporary table, so the role needs the database
  `TEMP` privilege, which PostgreSQL grants to `PUBLIC` by default.

### Concurrent reindex

This section is the complete rule; the API reference and the decision records point here.

`REINDEX … CONCURRENTLY` builds a new index and swaps it in, so the index gets a new OID while its
ledger record still names the old one. Plain `REINDEX` keeps the OID. An index record is **stale**
when its chain projects `managed`, its last event records an OID, and a live index of that name on
that table has another OID. A record with no OID, or a name with no live index, is never stale.

- **Candidates.** Every call reads, in one statement, the stale records of the model's tables. A
  stale record is a candidate when the model declares the index, no assert's `owns` names it, and its
  table is managed under its live identity and is not adopted in the same call (an adopting call
  leaves it for the next call).
- **Check** lists each candidate in `ledgerMaintenance.staleIndexRecords` without proving it: it runs
  neither definition proof for the record. The comparison itself can still build an index on a
  temporary copy of its table, when its text differs from the declaration. An index the comparison reads not valid refuses the call in check and apply alike (see
  [Refusals](#refusals)).
- **Apply** proves each candidate, in model table order then declaration order:
  1. against its declaration, with the scratch definition proof. An absent index is skipped. A
     difference only in a key collation, an operator class or operator-class parameters refuses the
     call `unsupported-change` before any step runs. Any other difference, or a definition that no
     longer builds, lists it as not re-recorded. An index the comparison reads not valid refuses the
     call before this proof; one that becomes not valid after the comparison's read is listed as
     not re-recorded (`it is not valid`). The proof looks a record up by the declared name, so it can
     also list another index of that name that the comparison did not pair.
  2. against the projection its chain recorded, on the same read. A difference, or a recorded
     projection that is incomplete (as after a table re-address), lists it as not re-recorded.
  3. its declaration is built as the version 3 generated postcondition that converge's own index
     creations write, so a later table re-address through `dbsp apply` reads it. If that fails, the
     index is listed as not re-recorded. No measured index shape reaches this case: proof 1 or
     converge's create refusal comes first.

  Each candidate that passes is re-recorded. Under its table's `ACCESS SHARE` lock, in its own
  transaction, the chain must still record the planned OID. Both proofs run again, then
  `adopt-intent` and `adopt` are appended with the live OID and the whole definition. The read-back
  must see the same OID and the same whole definition as the proof.
- **Order.** Index records run after table and sequence adoptions and before the generated changes.
  Backfills, records made before a removal, and re-records share one order, by table name, then
  index name, compared by code unit.
- **Reporting.** A re-record is ledger upkeep, not a plan step. It is not in `applied`, a check's
  `steps`, the key lists of `partially-applied`, or the plan digest. An apply reports
  `ledgerMaintenance: { rerecordedIndexes: [{ table, index }], unprovedIndexes: [{ table, index,
  reason }] }` on `no-drift`, `applied` and `partially-applied`, sorted by table then index name.
  `ledgerMaintenance` is present only when a list is not empty. An apply whose only work was
  re-records returns `no-drift`.
- **Failure.** A re-record that fails is not listed. It stops the executor at that step, so later
  index records and generated changes do not start. Application steps of the `before-generated-ddl`
  phase stay committed. The re-record's transaction rolls back and leaves nothing open; the next
  call plans again. The result follows the executor:
  - a refusal of the re-record itself (its proof, its recorded OID, its read-back) is
    `adoption-refused`;
  - any other failure, such as a lock timeout, an admission refusal, or the index renamed or
    dropped before the protocol reads its identity, is `execution-refused`;
  - either one becomes `partially-applied` when an earlier step of the executor's manifest
    committed; a committed application step alone does not count;
  - an unacknowledged COMMIT is `transport-ambiguous`.

  In `partially-applied`, re-record keys are left out of both key lists. A visible step that did not
  start stays in `notStartedStepKeys`. A committed re-record is in
  `ledgerMaintenance.rerecordedIndexes`.
- **Check and apply differ in two places.** A check skips the definition proofs that an apply runs
  for a candidate: an apply can refuse a hidden difference, or fail for a reason of the proof itself
  (such as a missing `TEMP` privilege), where the check only lists the candidate. A step can fail
  only while an apply executes.
- **Removal.** A stale index the model no longer declares is not re-recorded. Its removal runs the
  removal guards first, so a constraint dependent, the replica identity or a partitioned index still
  refuses `unsupported-change`. Otherwise it refuses `unmanaged-object` with the reason that its
  recorded identity is stale. To drop it, declare the index again and converge. Once an apply lists
  it as re-recorded, remove the declaration and converge again
  ([#1224](https://github.com/oorabona/db-semantic-planner/issues/1224)).
- **Deparse bound.** The recorded `keyDefinitions` and `predicate` are PostgreSQL's deparse under the
  session's `search_path`. A record written under one path and read under another can differ in
  text; the index is then listed as differing from the one recorded.
- **Rollback bound.** A binary older than this change reads a re-recorded chain as an
  `invalid-lifecycle-edge` for that index. It neither manages nor drops the index until it is
  upgraded.
- **Record formats.** Converge records an index it creates or re-records with its whole definition,
  as its index adoptions already did. An index created by `dbsp apply`, or by converge before this
  change, keeps the shorter generated projection until it is re-recorded.

A removal refused while converge plans writes nothing. One refused while it runs rolls back its own
transaction; what the call committed before it stays (a ledger `initialize` created, an index record or
a table adoption). A removal refuses with:

- `unmanaged-object` when converge cannot prove it manages the index or its table. The detail names
  the index and the table and, when one applies, the reason: its ledger record was released; its
  recorded identity is stale (the index was reindexed), with the way to drop it; it has no
  record of its own and is not valid; it is not named in the declaration recorded when the table was adopted; that declaration
  holds an unnamed index entry; its recorded definition no longer applies to the table; or its
  definition differs from the one recorded.
- `unsupported-change` when the index is one converge does not drop: a constraint depends on it (a
  primary key, unique or exclusion constraint that owns it, or a foreign key that references it); it
  is the table's replica identity; it is a partitioned index or attached to one; the model still
  declares its name; or a declared index with the same definition has no live index of its own name
  matching it.

Some indexes keep today's rules: no record is made while they are declared, and their removal is
refused with the reason above.

- A declared index satisfied by a live index of another name (a rename to an equivalent definition
  stays `no-drift` while that index is valid and ready; one that is not valid or not ready refuses the call, see
  [Refusals](#refusals)). When the model drops the declaration, the live index is handled like any other
  removal: dropped if its table's recorded adoption declaration names it and its definition matches.
- An invalid live index with no record of its own. An index converge already manages is dropped even
  when it is invalid, because its record proves it.
- An index released with `dbsp release`.
- Two indexes whose definitions were swapped.

Converge never plans the removal of an index the comparison accepts: an index the model implies as a
foreign key's automatic index, or an index that became a constraint's index.

## Removing a column

Remove the column from the model and list its exact physical table and column names in
`allowDropColumns`. Apply and check accept the same option. An omitted or empty list leaves
column removals refused as `unsupported-change`.

For example, build `newPhysical` without `files.dirty_at` and set
`const options = { allowDropColumns: [{ table: 'files', column: 'dirty_at' }] }`.
Preview with `migratePg(pool, { physical: newPhysical }, { ...options, mode: 'check' })`, then use
`migratePg(pool, { physical: newPhysical }, { ...options, mode: 'apply' })` to apply the change.

The ledger must prove the live table and the column's PostgreSQL attribute number. The calling
role must be the table's recorded controller and have PostgreSQL authority to alter it and to
take an `ACCESS EXCLUSIVE` lock. The table
must be standalone and keep at least one user column. Converge refuses separately identifiable
dependencies, such as a view, an index or an owned sequence. Remove such dependencies in a prior
operation. Migrate whole-row consumers and replication subscribers that use the old field before
applying.

For the removals listed in `allowDropColumns`, use `allowEventTriggers` in check and apply to name
the PostgreSQL event triggers you accept running. Each entry is an exact, case-sensitive trigger
name as stored in PostgreSQL. Absent names have no effect. Converge leaves the triggers enabled, and
the caller is responsible for their behavior during the removal. Converge refuses a qualifying
unlisted trigger visible at planning or at the recheck under the table lock. Keep event trigger
definitions and enablement stable from planning through the drop. A malformed list is refused as
`invalid-options` before connecting.

Converge sets the removal transaction's initial `search_path` to `pg_catalog, pg_temp`. A trigger
function can resolve application objects by qualifying their names or setting a search path that
includes them. Check verifies admission through catalogue reads. If a trigger raises an error
during apply, PostgreSQL rolls back that column removal. A trigger's session-level settings can
affect later statements on the same client during the migration.

Check lists the removal after the ordinary generated work and the application steps. Apply uses
the same order, so an `after-generated-ddl` once step can read the old column and populate any
new columns. Exclude writes to the old field and DDL that could change its identity or meaning
from verification through the drop. If that exclusion lapses after the once step commits,
reverify the source and copied values before retrying. A committed once step keeps its record.
PostgreSQL removes the column and its values from the table's logical schema.

An `after-generated-ddl` assert also runs both inspections and any repair before
the opted-in drops. Its SQL must work on later calls once the old column is gone.

### Re-adopting a table with an older ledger record

If `unmanaged-object` says the table record predates positional proof, verify the live table
identity, column names and data against the old model as the deployment role. Pause other
schema management during the recovery. Prepare `oldPhysical` with the old column still
declared and mark only the target table `adopt: true`. Keep the old comparison options,
including any external indexes or application-owned surfaces.

1. Preview the old model with the options below and confirm there is no unrelated work.
2. Release the target table's existing managed address with `releasePgManagedAddress` or
   `dbsp release`.
3. Rerun the preview. The only generated step should be adoption of the target table.
   Verify any application work is safe and check for unrelated index maintenance.
4. Apply the guarded old model. Confirm the ledger records the new position proof and the
   deployment role, then preview and apply the new model using `allowDropColumns`.

Use `migratePg(pool, { ...oldProgram, physical: oldPhysical, requireAdoptionController: true }, { ...oldOptions, initialize: 'never', mode: 'check' })`
for both previews. After release and verification of the second preview, call
`migratePg(pool, { ...oldProgram, physical: oldPhysical, requireAdoptionController: true }, { ...oldOptions, initialize: 'never', mode: 'apply' })`.

If another role claims the table between preview and apply, the guarded call refuses
`adoption-refused` before running any step. If recovery is interrupted, check the ledger
and live identity before resuming the release or re-adoption. Verify the column names and
values again if there was any lapse in excluding DDL that could change the column identities.

## Results

| `result.kind` | Meaning |
|---|---|
| `no-drift` | Nothing to apply for the declared tables, sequences and enums, every `once` [application step](#application-steps) recorded, and every `assert` healthy. It describes the plan: index re-records, if any, are reported separately in `ledgerMaintenance`. |
| `applied` | Every planned step committed. `applied` lists the ordinary generated and adoption change kinds, followed by `application-step:<id>` for each application step that recorded a run and then a `drop_column` entry for each opted-in removal. It names no re-record. |
| `partially-applied` | The steps in `completedStepKeys` committed; those in `notStartedStepKeys` did not commit (a step whose transaction rolled back is listed there too). `detail` says why. Both lists cover generated and adoption steps only, not re-records: `before-generated-ddl` application steps that already ran stay committed and are not listed. |
| `transport-ambiguous` | The connection was lost while a COMMIT was in flight. The next call observes whichever state PostgreSQL holds. |

`no-drift`, `applied` and `partially-applied` can carry `ledgerMaintenance`, described under
[Concurrent reindex](#concurrent-reindex).

## Checking without applying

`migratePg(pool, { physical }, { mode: 'check' })` takes the ledger lock, runs the checks and
planning refusals an apply runs before it starts executing (except the definition proof of a stale
declared index, see [Concurrent reindex](#concurrent-reindex)), and returns without executing:

| `result.kind` | Meaning |
|---|---|
| `no-drift` | An apply would find nothing to do in the plan. Re-record candidates are listed in `ledgerMaintenance.staleIndexRecords` (see [Concurrent reindex](#concurrent-reindex)). |
| `would-apply` | `steps` lists, in execution order, the steps an apply would run, re-records left out. A generated or adoption step has `stepKey`, `kind` (a change kind, `adopt_table`, `adopt_sequence` or `adopt_index`), `address`, and the `table`, `column` and `details` of its change; an `adopt_index` step has `table`, `details` (`Adopt index <name>`) and `dependencyOrder`. An [application step](#application-steps) has only `kind: 'application-step'`, its `id`, `step` (`'once'` or `'assert'`) and, for an assert, `inspected`. `planDigest` identifies that plan. |

Before executing, a check refuses as an apply would (`busy`, `ledger-absent`, `database-read-only`,
`unsupported-change`, …), with the two differences described under
[Concurrent reindex](#concurrent-reindex). It never creates a ledger: with no ledger it refuses
`ledger-absent` whatever `initialize` says. With a ledger, `initialize: 'adopt-existing'` lists the
adoptions an apply would run. It commits nothing: the comparison's scratch DDL runs in a transaction that
is rolled back, which is why a read-only target is refused, and the ledger is unchanged. Its answer
holds for the moment it was taken: another session can change the database before your next apply,
and checks the executor makes only while executing, such as re-verifying an adopted table when it
claims it, can still refuse that apply. A literal or a type with a required `mode: 'check'` yields
`PgMigrateCheckResult`. An options value typed as `MigratePgOptions` yields the union of the check and apply results.
[ADR 0008](https://github.com/oorabona/db-semantic-planner/blob/main/docs/adr/0008-convergence-program.md)
records the decision.

### What a check costs

PostgreSQL itself renders the CHECKs, the defaults and the predicates of partial indexes on columns
before they are compared. The expressions of all tables are sent together, so on an up-to-date schema
the number of queries of this comparison depends on the kinds of expressions the schema holds, not on
the number of tables. Planning an apply and comparing with `dbsp verify` work the same way.

A check also groups what it reads of the ledger and of the catalogue for all tables, indexes and
sequences. For the same kinds of objects, its number of queries does not depend on the number of
tables when all of this holds:

- the schema matches the model, and every object has its ledger record;
- PostgreSQL accepts every expression and every common read;
- the role may create temporary tables;
- no index with an expression or an operator class differs in its text from the one read back;
- the program has no [application steps](#application-steps), which send queries of their own.

It was 53 to 64 on the schemas we measured, with foreign keys, CHECKs, defaults, indexes and
sequences. An automated test keeps it at 70 or less on such schemas. An apply reads the ledger one
object at a time, about eight queries per table, because it decides on what it reads at that moment.

A call sends more queries when:

- **PostgreSQL refuses an expression.** Each check then sends four or five more queries per table for
  each of the two rounds of expressions, and compares the table with the refused expression one
  expression at a time. For a CHECK, the warning `Could not canonicalize …` names the table and the
  constraint to correct. For a default or an index predicate of the model, the comparison fails. The
  message does not name the expression: read the `table` and `column` fields of the error for a
  default, and its `rejectedPredicates` field for a predicate. `dbsp verify` prints the message only.
  When PostgreSQL accepts an expression but refuses to read its own text a second time, the
  comparison goes on and can report a difference.
- **An index with an expression or an operator class differs in its text from the one read back.** Each
  such index takes about eight more queries, to compare the two definitions.
- **The role may not create temporary tables.** No expressions are sent together, and the warnings and
  refusals are the usual ones. The same holds for a session with `standard_conforming_strings` off
  when the database has a partial index on columns and the model declares none.
- **PostgreSQL refuses a common read that decides whether objects are managed**, for example because a
  privilege is missing. The check then reads those objects one at a time, as an apply does. It does
  not for the proof that `requireAdoptionController` asks for nor for the ledger records of the
  application steps, which report the refusal, nor after a timeout or a cancellation, which stops the
  check.
- **There is work to do.** Differences have queries of their own. So do some objects without a ledger
  record, such as an index: each check proves them again until an apply records them.

The time of a call has two parts, which dbsp does not report apart: its own work, and the work of
your [application steps](#application-steps). To see them, time the whole call, and add up the time
spent inside each `inspect` and `apply` you wrote; the rest is dbsp. That rest includes what dbsp
does for the steps. A check reads the ledger records of all steps with one query, and the current
role at most once, whatever the number of steps. Each `assert` that it inspects adds a few queries,
plus those of your `inspect`. The CHECKs that an `assert` [owns](#owned-surfaces) are compared
together, whatever the number of tables: about 20 to 35 more queries for that step when the role may
create temporary tables and PostgreSQL accepts every expression and every common read. Otherwise the
number grows with the number of tables. An apply that runs a step reads the ledger for each step,
and its owned CHECKs one table at a time: about 20 queries for a table with one CHECK, more for each
other CHECK, and more when PostgreSQL must read a text a second time. It compares them before the
step's `inspect`, and again after its `apply` when there was something to repair.

If PostgreSQL stops the comparison for another reason, such as a timeout or a cancellation, the call
fails at once. When the expressions were sent together, the error says how many expression texts were
to be read, not which one was running. For the CHECKs that an `assert` owns, it names the step
instead.

An event trigger sees this work. `TimeZone`, `DateStyle`, `IntervalStyle`, `search_path` and
`standard_conforming_strings` are put back after each statement on a temporary table. A trigger that
changes another setting can change what is compared. When expressions are sent together, a trigger that
reads the text of the running query, with `current_query()` for example, sees many statements at once.
The expressions of an existing table then share a temporary copy of it, with a second copy when its
columns change and a text must be read a second time. So there can be fewer temporary tables than with
one expression at a time, in another order, and one can hold several expressions: a trigger that decides
on what else a temporary table holds can change what is compared.

## Application steps

Work the model cannot declare (a backfill, a function or trigger you maintain yourself, dropping an
obsolete table) goes in the program's `steps`. Migration runs it under the schema's lock and
records it in the ledger.
A step must not create or change what converge compares on a declared table: its columns, keys,
foreign keys, CHECK constraints and indexes (other than [owned surfaces](#owned-surfaces) and
[external indexes](#external-indexes)). The next call would compare an unowned difference against
the model and refuse `unsupported-change` before any step runs. Functions, triggers, data, and
tables the model does not declare are outside the comparison.

```typescript
// doctest: skip — illustrates the option only
await migratePg(pool, {
  physical: createPgPhysicalModel({ mode: 'logical', model, schema: 'app' }),
  steps: [
    {
      kind: 'once',
      id: 'backfill-project-state',
      digest: 'v1',
      phase: 'after-generated-ddl',
      apply: async (tx) => {
        await tx.query('INSERT INTO app.project_state (project_id) SELECT id FROM app.projects ON CONFLICT DO NOTHING');
      },
    },
    {
      kind: 'assert',
      id: 'touch-function',
      digest: 'v3',
      phase: 'after-generated-ddl',
      inspect: async (tx) => {
        const { rows } = await tx.query<{ readonly ok: boolean }>(
          "SELECT coalesce(pg_catalog.strpos(pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure('app.touch()')), '-- touch v3') OPERATOR(pg_catalog.>) 0, false) AS ok",
        );
        return rows[0]?.ok === true ? 'healthy' : 'unhealthy';
      },
      apply: async (tx) => {
        await tx.query('CREATE OR REPLACE FUNCTION app.touch() RETURNS integer LANGUAGE sql AS $$ SELECT 1 -- touch v3 $$');
      },
    },
  ],
}, { initialize: 'adopt-existing' });
```

- A `once` runs the first time and is recorded with its `digest`; later calls skip it. Changing its
  body needs a new `id`: the same `id` with another `digest` refuses `application-step-changed`.
- Every apply call inspects each `assert` by the time its phase comes. When it answers
  `'unhealthy'`, converge runs `apply`, inspects again, and records the run only if the database is
  now healthy; otherwise it refuses `application-step-failed`. A check inspects an assert only when
  nothing else is pending (see below).
- `phase: 'before-generated-ddl'` runs before converge's first generated DDL change.
  `'after-generated-ddl'` runs after ordinary DDL and before [opted-in column removals](#removing-a-column).
  Steps run in the order given within a phase.
- Each step runs in one transaction on converge's connection: its admission, `inspect`, `apply`,
  re-inspection and ledger record commit or roll back together. An `assert` inspected during
  planning is inspected there in a separate read-only transaction that is rolled back; if the plan
  has work, it is inspected again in its execution transaction, and if every assert is healthy and
  nothing else is pending, converge returns `no-drift` without one. `tx.query` sends one statement per call
  and refuses transaction-control statements (`BEGIN`, `START`, `COMMIT`, `END`, `ROLLBACK`, `ABORT`,
  `SAVEPOINT`, `RELEASE`, `SET TRANSACTION`, `SET SESSION CHARACTERISTICS`); this guards against
  mistakes, not against code that runs with the same role. `PREPARE TRANSACTION` is not checked: a
  step must not use it. A step must not release advisory locks
  (`pg_advisory_unlock_all()` and the like): converge's own lock lives on the same connection. `lock_timeout` is 5 s unless the step sets `lockTimeoutMs`;
  `statement_timeout` applies only if the step sets `statementTimeoutMs`, to `inspect` as well as
  `apply`. Both are whole milliseconds from 1 to 2147483647.
- Each step transaction sets `search_path` to the converged schema, `pg_temp`, then the
  connection's own entries, so `current_schema()` is the physical model's `schema` and an unqualified
  `CREATE TABLE` or `CREATE FUNCTION` lands there whatever the pool's default is. Unless the
  connection's own `search_path` names `pg_catalog` explicitly, PostgreSQL searches it first.
  Unqualified names then resolve by PostgreSQL's own search-path and type-resolution rules, under
  which a function or operator in that schema can be chosen over a built-in one; qualify a name
  (`pg_catalog.lower(…)`, `OPERATOR(pg_catalog.+)`) wherever its schema matters. A table in that
  schema is found before a session temporary table of the same name, and a name absent from it
  continues down the path, like any query your application runs with that path. A schema literally
  named `$user` cannot be a converge target: `migratePg` refuses a schema the DDL renderers cannot
  write.
- `lockTimeoutMs` and `statementTimeoutMs` set PostgreSQL's `lock_timeout` and `statement_timeout`
  in the transactions that run the step's `inspect` or `apply`, so they limit each lock wait and
  each statement there, converge's ledger statements included. They do not limit how long the
  callback takes overall. Converge's planning admission runs without them.
- Use `SET LOCAL`, not `SET`: session-level effects (`SET`, `SET ROLE`, `LISTEN`, `PREPARE`,
  temporary tables, session advisory locks) are not part of the step and can affect the rest of that
  converge call. Converge discards its checkout when the call ends. `tx` is valid only until the
  callback returns.
- An error in a step rolls it back and records nothing; converge stops with
  `application-step-failed`, and what committed before stays committed. The next call retries it.
  If the connection is lost while the step's `COMMIT` is in flight, the result is
  `transport-ambiguous` instead: the step may or may not be recorded, so call `migratePg` again and let it
  observe the ledger rather than repeating the step's work yourself.
- A recorded run appears in `applied` as `application-step:<id>`. `no-drift` means no generated
  change, every `once` recorded and every `assert` healthy.
- An `assert` is inspected before anything runs only when nothing else is pending (no generated
  change, every `once` recorded, no earlier assert found unhealthy), since only then does its answer
  decide `no-drift`. Otherwise it is inspected when its phase comes, so an `after-generated-ddl`
  assert can read tables the same call creates, or what an earlier assert repaired. Every step's
  ledger record is still checked before anything runs, so a malformed or foreign record refuses
  before any step commits. Check mode never runs `apply` and lists pending steps as `application-step` entries of
  `steps`: each unrecorded `once`, and each `assert` either with `inspected: true` (inspected read-only
  and unhealthy) or, when other work is pending, with `inspected: false` (not inspected; apply will).
- dbsp cannot compare function bodies: the `digest` is your statement that a step changed.
- Steps apply to the converged schema only; `scope: 'database'` is refused.

### Owned surfaces

An `assert` may declare `owns` for named declared CHECK constraints, column types, and named
declared indexes that its `apply` maintains. `table`, `column`, and CHECK `name` are model names;
an index `name` is its resolved physical name (the naming plugin's resolved explicit name, or the
default index name). Converge leaves owned surfaces out of its schema comparison and planning, does
not emit an owned CHECK or index on a fresh table, and does not check one during adoption. For owned
CHECKs it renders the state handed to `inspect` and `apply`; the step decides whether that state is
healthy. Other column properties, including defaults and nullability, remain compared.
The CHECK text passed to `tx.query` is physical SQL: use database column names
in the expression; identifiers inside the expression are not rewritten.

```typescript
// doctest: skip — illustrates an assertion-owned CHECK
{
  kind: 'assert', id: 'project-state-check', digest: 'v2',
  phase: 'after-generated-ddl',
  owns: { checks: [{ table: 'projects', name: 'project_state_check' }] },
  inspect: async (_tx, owned) =>
    owned.checks.every((check) => check.state === 'healthy') ? 'healthy' : 'unhealthy',
  apply: async (tx, owned) => {
    const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`
    const check = owned.checks[0]!
    await tx.query(`ALTER TABLE ${quoteIdentifier(check.physicalTable)} DROP CONSTRAINT IF EXISTS ${quoteIdentifier(check.physicalName)}`)
    await tx.query(`ALTER TABLE ${quoteIdentifier(check.physicalTable)} ADD CONSTRAINT ${quoteIdentifier(check.physicalName)} CHECK (state IN ('ready', 'archived'))`)
  },
}
```

`owns` must be a non-empty object containing only `checks`, `columnTypes`, and `indexes` arrays; every
named table, column and CHECK must be declared by the logical model; at
runtime, a list set to `undefined` is treated as absent.
Entries have exactly the required non-empty string fields and must name one declared surface; no
surface may be owned twice. CHECKs and indexes require `after-generated-ddl`. An owned unique index
cannot be a key referenced by a declared foreign key toward the converged schema. A `once` cannot own anything.
An assert's `inspect` and `apply` both receive a second, read-only `owned` parameter. Its `checks` are in the declared `owns.checks`
order and carry model `table`/`name`, resolved `physicalTable`/`physicalName`, and one of `healthy`,
`absent`, `unrenderable`, `definition-mismatch`, or `unvalidated`. Treat `unrenderable` as unhealthy:
it means PostgreSQL could not render the declared expression yet. `apply` can use the physical names
for DDL; rendered definitions are intentionally not exposed. A CHECK-owning step must run after every
other step that owns a column type on the same table in execution order (a step owning both is allowed), so rendering
uses the current live column types.
`owns` is not part of the recorded step, so changing it never refuses `application-step-changed`;
it changes the check-mode `planDigest`.

An equivalent live index with a different name remains an unowned live index and is refused as
drift. `dbsp plan` and `dbsp apply` do not read `owns`, so they still report such drift. To stop
ownership, remove its entry: the next converge compares it again and refuses a difference as it
would without `owns`. Removing an index's declaration together with its `owns` entry hands the index
back to converge's removal rules: it is dropped when they admit it. To keep it, name it in
[`externalIndexes`](#external-indexes).

## Refusals

A refusal throws `PgMigrateRefusalError`: `refusal` names the case and `detail` explains it;
`changes` carries planning context and can be empty. A `create_index` or `drop_index` change includes
`index` whenever its index has a name: always for a live index and for a model built in `mode: 'logical'`,
which names every index; a `mode: 'physical'` snapshot passes its own names through, absent ones included.
An error raised before execution starts — an
invalid model, a connection failure, a database error while planning — is thrown as it is, except a
database error inside an `initialize` preflight scope (a missing privilege, for example), which
becomes `initialization-refused` with the error in `initialization.detail`, and an error in an
application step's `inspect` or `apply`, or while rendering an owned CHECK's state, which becomes
`application-step-failed` naming the step. A rendering failure carries the original error as
`cause` and, when it has a SQLSTATE, reports that SQLSTATE and PostgreSQL message in `detail`.
A callback failure identifies the step in `detail` and retains the thrown value as
`error.cause.cause`, where `error` is the `PgMigrateRefusalError`. A failed cleanup of
that rendering scope destroys the session: during planning only the rendering scope is rolled back
and no step ran; during execution the step transaction rolls back as for any `application-step-failed`. A failure
during execution becomes an `execution-refused`, `adoption-refused` or `application-step-failed`
refusal, or a `partially-applied` or `transport-ambiguous` result.

| `refusal` | Meaning |
|---|---|
| `invalid-options` | The program or run options contain an unknown own key, enumerable or otherwise. The program accepts `physical`, `externalIndexes`, `existingTableIndexes`, `requireAdoptionController` and `steps`. The run options accept `mode`, `initialize`, `allowDropColumns` and `allowEventTriggers`. The refusal also covers a missing or inconsistent physical model, or `mode` is not `'apply'`, `'check'` or absent, `initialize` is not `'never'`, `'pristine'`, `'adopt-existing'` or absent, `existingTableIndexes` is not `'refuse'`, `'build-in-transaction'` or absent, a step is malformed (duplicate or empty `id`, empty `digest`, unknown `phase`, `scope` other than `'schema'`, a timeout that is not a whole number of milliseconds from 1 to 2147483647, or a missing `inspect` or `apply`), `owns` is malformed, duplicated, undeclared, in the wrong phase, reserves a foreign-key unique key, or runs a CHECK owner before another column-type owner for the same table, or `externalIndexes` is malformed, duplicated, names an undeclared table, or names a declared index. The same refusal covers invalid [column removal options](#removing-a-column) and invalid `requireAdoptionController` values. That option accepts `true` with `initialize: 'never'` or no explicit initialization. |
| `application-step-changed` | A `once` step already recorded under its `id` is declared with another `digest`. Give the changed step a new `id`. |
| `application-step-failed` | A step's `inspect` or `apply` threw, owned CHECK state rendering failed, an `assert` stayed unhealthy after `apply`, or a step timed out. It names the step and carries the original rendering error as `cause`; failed rendering-scope cleanup destroys the session. During planning only that scope is rolled back and no step ran; during execution the step transaction is rolled back and not recorded. |
| `ledger-absent` | The schema has no ledger. Initialize it in apply mode with `initialize: 'pristine'` or `initialize: 'adopt-existing'`, or run `runPgReinitializePreflight`. Check mode requires an existing ledger. |
| `initialization-refused` | `initialize` could not create the ledger: under `'pristine'` a declared table or sequence already exists, or the schema does not exist, or the role lacks a privilege. `initialization` carries the failing home, a refusal code, the step and the detail; the `'pristine'` guard's code is `pristine-live-relations`, other failures carry the preflight's code. The schema's ledger is created only after `dbsp_meta` is ready, so a refused `dbsp_meta` leaves the schema without a ledger and the next call refuses again; a refusal of the schema itself can leave `dbsp_meta` prepared, which the next call reuses. |
| `incompatible-ledger` | The schema's ledger fails its currency check; `detail` gives the reason. |
| `unsupported-server` | PostgreSQL is older than 15. |
| `database-read-only` | The target refuses writes (a standby, or a session whose transactions are read-only); converge checks this before comparing and writes nothing, even when the model already matches. A target that becomes read-only after that check and before converge's first write is reported `execution-refused`, with the reason in `detail`; after earlier steps committed, the result is `partially-applied`. |
| `busy` | Another converge call or transition writer holds the schema's ledger lock, or every open claim belongs to a run still executing. Retry after a delay. |
| `recovery-required` | Earlier runs left open claims. Reconcile each run in `runIds` with `reconcilePgTransitionRun(pool, runId)` (the pool must allow two connections) or `dbsp reconcile --db <database> <run-id>`; `busyRunIds` lists runs still executing. `executionIds` lists claims no readable journal run explains; no public operation resolves a claim by execution id, so they need the ledger owner. Call converge again once no claim is open. |
| `unsupported-change` | The model asks for a change converge does not apply, including the removal of an index converge does not drop (see [Index records and removals](#index-records-and-removals)), the validation of a CHECK constraint (`converge refuses change validate_constraint`), and what [Indexes and foreign keys on existing tables](#indexes-and-foreign-keys-on-existing-tables) refuses. A declared index whose live index is not valid or not ready, on a table converge manages, refuses the whole call before any step, in check and apply: one `converge refuses invalid index <index> on <table>: …` entry per index, sorted by table then index name and joined by `; `, naming its repair (for a standalone index, `DROP INDEX` once no build, reindex or concurrent drop of it is in progress, then run `migratePg` with `mode: 'apply'` and `program.existingTableIndexes` set to `'build-in-transaction'` to rebuild it, or `REINDEX INDEX` for one declared on an expression, which converge does not rebuild on an existing table; for an index attached to a partitioned index, `REINDEX INDEX` then `ALTER INDEX … ATTACH PARTITION`; for a partitioned index, a valid attached index on every partition). One such index blocks every other change of the call until it is repaired. An index the comparison read not valid that is gone when converge reads it again is reported as gone or replaced: call `migratePg` again. On a table declared `adopt: true` the difference in a foreign key refuses the adoption. For a declared index refused for a hidden definition difference, recreate the index as declared. A live foreign key whose definition differs from its declaration, or an ordinary one that is `NOT ENFORCED` and declared enforced, is refused with its details: one entry per constraint, sorted by table then live constraint name and joined by `; `. For the second, `converge refuses foreign key <live name> on <table>: …` ends with the statement to run once no row breaks the constraint (`ALTER TABLE … ALTER CONSTRAINT … ENFORCED`). An extension installed in another schema than the declared one is refused in the same way, with both schemas (see [Extensions in a comparison](./extensions#extensions-in-a-comparison)). A change of partitioning and the removal of an enum value give their own details too. Other refused changes follow as `converge refuses change <kinds>`. The statement in `detail` is exact; the CLI's text output escapes backslashes and line breaks. `dbsp verify` reports the second as an `fk_not_enforced` error and `dbsp apply` refuses it; on a table declared `replace: true` it refuses the replacement itself, which would re-create the table without its foreign keys. Otherwise plan it with `dbsp plan` and `dbsp apply`, or change the model. |
| `unmanaged-object` | A live object at an address converge would manage is not managed by dbsp: an existing table or sequence, an object created while converge was running, an index whose removal converge cannot prove it manages, or a `NOT VALID` foreign key to validate that dbsp does not manage under that name (`converge refuses validate_constraint <name> on <table>: dbsp does not manage a constraint of that name`). `dbsp migrate` exits 75 for it. |
| `unmanaged-parent` | A change targets a table dbsp does not manage. |
| `concurrent-drift` | A declared object disappeared while converge was planning. |
| `adoption-refused` | An index record or re-record that refused in its own transaction (its proof, recorded OID or read-back; see [Concurrent reindex](#concurrent-reindex) for re-records, whose other failures are `execution-refused`), or a table or sequence marked `adopt: true`, or treated as marked under `initialize: 'adopt-existing'`, could not be adopted. With an unknown ledger state, it is absent or differs from its declaration by more than the parts that converge adds (see [Restoring a backup under a newer model](#restoring-a-backup-under-a-newer-model)); a sequence is also refused when it is owned by a column (`OWNED BY`, serial or identity), is not `bigint` with cache 1, or is declared in another schema. An object already managed under the same catalogue identity is skipped, and its drift follows the ordinary rules (for example `unsupported-change`). Any other ledger state is refused, which includes a managed object that was dropped and recreated; converge offers no way to take over a table or sequence; a declared index taken over after a concurrent reindex is described under [Concurrent reindex](#concurrent-reindex). |
| `execution-refused` | The executor refused or failed a step; `detail` says why. |

## Adopting an existing install

If an earlier version of your application created its tables without dbsp, `migratePg` refuses
them as `unmanaged-object`. Two ways take them into management:

- `initialize: 'adopt-existing'` at every start. On every call, each declared table and standalone
  sequence that exists in the schema is treated as marked `adopt: true`, and each one that does not
  exist is created, whatever its declared flag. A call that stops part-way resumes on the next start.
  A table someone creates later outside dbsp is adopted under the same rules rather than refused.
- One pass in which the model marks each table `adopt: true`, then drop the flag. The rules below
  apply to both ways:

- A table is adopted only if it exists, its ledger state is unknown, and the schema comparison matches
  its columns, types, defaults, keys and indexes, except for the parts it lacks that converge would add to a
  table it manages (see [Restoring a backup under a newer model](#restoring-a-backup-under-a-newer-model)). Indexes follow the lookup rule in
  [Index records and removals](#index-records-and-removals). The comparison masks
  [external indexes](#external-indexes) and [owned surfaces](#owned-surfaces), including owned CHECKs,
  indexes and column types. A mismatch found while planning refuses
  `adoption-refused` before any adoption step runs. A table that passes these checks is still refused
  `unsupported-change` when one of its declared indexes has a hidden definition difference (see
  [Index records and removals](#index-records-and-removals)). In both refusals,
  `initialize: 'adopt-existing'` may already have created the ledger.
- Each table is adopted in its own transaction. A table that changes while its adoption runs is
  refused, and tables adopted earlier in the same call stay adopted; the next call skips them. That
  includes a missing part that someone adds in the meantime.
- A table that is already managed is never adopted again, with `adopt: true` or
  `adopt-existing`: its model changes converge like those of any managed table.
- Adopting a table also records eligible indexes found at their declared names in the same call
  (see [Index records and removals](#index-records-and-removals)).
- A declared index that is not valid on a table the call adopts does not stop the adoption; the next
  call, which reads the table as managed, refuses it with its repair (see [Refusals](#refusals)).
- Without `adopt-existing`, `adopt: true` on a table that does not exist is refused, so do not set it
  on a fresh install.

A sequence created outside dbsp is refused as `unmanaged-object` too. Declare it with `adopt: true`
in the schema's `sequences` for the same pass, or converge with `initialize: 'adopt-existing'`:

- It is adopted only if it is a standalone sequence (not owned by a column through `OWNED BY`, serial
  or identity), `bigint` with cache 1, in the schema converge targets, its ledger state is unknown,
  and its start, increment, minimum, maximum and cycle match the declaration.
- Its current value is never read or reset: the next `nextval` continues where it was.
- The match is observed on the adoption's own session before it commits. PostgreSQL has no lock that
  keeps a sequence from being altered in between, so an `ALTER SEQUENCE` running at that moment is
  not excluded.
- Type, cache and ownership are checked only when adopting. A managed sequence later altered on them
  is not reported as drift.
- `adopt: true` kept on a sequence that is already managed is a no-op. Only `migratePg` and
  `dbsp migrate` adopt sequences; `dbsp plan` and `dbsp apply` refuse a sequence marked `adopt: true`.

```typescript
// doctest: real-db-only — adopts a table created outside dbsp
import { migratePg, createPgPhysicalModel, runPgReinitializePreflight } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

await pool.query('CREATE SCHEMA IF NOT EXISTS converge_guide');
const report = await runPgReinitializePreflight({
  pool,
  schemas: ['converge_guide'],
  declarations: { version: 1, digest: 'none', declarations: [] },
  writeAdoptionFile: async () => {},
});
if (report.scopes.some((scope) => scope.outcome === 'failed' || scope.outcome === 'not-attempted')) {
  throw new Error('preflight did not prepare every scope');
}
// A table an earlier version created by hand.
await pool.query(
  'CREATE TABLE IF NOT EXISTS converge_guide.legacy_notes ("id" integer NOT NULL PRIMARY KEY, "body" text NOT NULL)',
);

const tables = {
  legacy_notes: {
    id: { type: 'integer', primaryKey: true },
    body: 'text',
  },
} as const;

// The one-time pass over the existing install.
await migratePg(pool, {
  physical: createPgPhysicalModel({
    mode: 'logical',
    model: schema(tables, { legacy_notes: { adopt: true } }).model,
    schema: 'converge_guide',
  }),
});

// Every later start omits adopt.
const result = await migratePg(pool, {
  physical: createPgPhysicalModel({
    mode: 'logical', model: schema(tables).model, schema: 'converge_guide',
  }),
});
if (result.kind !== 'no-drift') throw new Error(`expected no-drift, got ${result.kind}`);
```

### Restoring a backup under a newer model

A restored database can lag the model: the new version of your program declares an index, a table or a
column that the backup does not have. One call adopts what exists and adds what is missing:

- If the restored schema has no ledger, call `migratePg` with `initialize: 'adopt-existing'`.
- If the backup brought the ledger of another database, the call refuses `incompatible-ledger` or
  `initialization-refused`. Run `runPgReinitializePreflight` once, then make the same call.

The parts that a call adds to a table it adopts are missing columns, indexes and foreign keys, each under the rules of
a table converge already manages: an index needs `existingTableIndexes: 'build-in-transaction'`, for
example (see [Indexes and foreign keys on existing tables](#indexes-and-foreign-keys-on-existing-tables)).
Every adoption comes first, then the additions and the new tables. Check mode lists all these steps once
the schema has a current ledger; without one it refuses `ledger-absent`.

Any other difference refuses the adoption while the call plans it, and the call then adopts and creates nothing: another type, a
missing CHECK, a column that is `NOT NULL` only in the database, or a column or an index that the model does not
declare. Correct the difference by hand, or run the version of your program that made the backup first,
then the new one. Repeat the call after a refusal without another reinitialization: the ledger that the
first call prepared is still valid.

If an addition fails, for example a unique index over duplicate rows, the call returns
`partially-applied`: the tables stay adopted. Correct the rows, and the next call plans only what is left.

```typescript
// doctest: real-db-only — adopts a restored table and adds a missing column and index
import { migratePg, createPgPhysicalModel } from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

// The table as the backup holds it.
await pool.query('CREATE SCHEMA IF NOT EXISTS restored_guide');
await pool.query(
  'CREATE TABLE IF NOT EXISTS restored_guide.notes ("id" integer NOT NULL PRIMARY KEY, "body" text NOT NULL)',
);

const program = {
  physical: createPgPhysicalModel({
    mode: 'logical',
    model: schema({
      notes: {
        id: { type: 'integer', primaryKey: true },
        body: 'text',
        author: { type: 'text', nullable: true },
      },
    }, {
      notes: { indexes: [{ name: 'notes_author', columns: ['author'] }] },
    }).model,
    schema: 'restored_guide',
  }),
  existingTableIndexes: 'build-in-transaction',
} as const;

const result = await migratePg(pool, program, { initialize: 'adopt-existing' });
if (result.kind !== 'applied' && result.kind !== 'no-drift')
  throw new Error(`expected a converged schema, got ${result.kind}`);
// The first call applies 'adopt_table', 'add_column' and 'create_index'; the next ones find no drift.
```

## Going back to version 13.2.0

Version 13.2.0 of `@dbsp/adapter-pgsql` can check, migrate and adopt on a database that version 14.0.0
has used, with a model written for 13.2.0. Finish any interrupted migration or stored plan
first. Version 13.2.0 does not see the attributes of foreign keys that it cannot declare, such as
`MATCH FULL`: it reports no drift on them.

## External indexes

Some indexes cannot be declared in the model, for example indexes with extension-specific options.
Create them yourself after `migratePg`, and name them so converge leaves them alone:

```typescript
// doctest: skip — illustrates the option only
await migratePg(pool, {
  physical: createPgPhysicalModel({ mode: 'logical', model, schema: 'app' }),
  externalIndexes: [{ table: 'documents', name: 'documents_search_index' }],
});
```

Each entry names a declared table and the exact physical index name. An undeclared index is drift
unless it is an automatic foreign-key index or column-UNIQUE index that comparison accepts; use
`externalIndexes` to keep one. Converge never drops a live index
named here and does not report it as drift. This is unlike `owns`: an external index is not
declared in the model and only filters a live-side `drop_index`; an owned index remains declared,
is removed from both comparison sides, and is maintained by an assert. An index converge would
otherwise drop, such as one whose declaration and `owns` entry you removed, is kept when you name
it here.

The mask filters only the `drop_index` of an external index. When an external index satisfies a
declaration, the comparison pairs it, so if it is not valid the call is refused as described under
[Refusals](#refusals).

## Running alongside `dbsp apply`

`migratePg` and `dbsp apply` take the same ledger lock without waiting. On the same schema at the
same time, a `migratePg` call that finds the lock taken refuses `busy`, and a `dbsp apply` run stops
at the contested step with `execution-failed`, or `partially-applied` after earlier steps. Run them
one after the other.
