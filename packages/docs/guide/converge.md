---
title: Startup Convergence
---

# How to converge a schema at application start

`convergePg` applies the additions your declared model needs to a PostgreSQL schema, from inside
your application, at every start, with no plan to review. It also records the indexes it manages
and drops one of them once the model stops declaring it. It compares the tables, sequences and
enums the model declares. Changes it does not apply unattended are refused while
planning; plan those with
`dbsp plan` and `dbsp apply`. The decision and its limits are recorded in
[ADR 0007](https://github.com/oorabona/db-semantic-planner/blob/main/docs/adr/0007-startup-convergence.md).

## When

- Your application owns its schema and must create it on a fresh install.
- A new version adds tables, or columns that are nullable or NOT NULL with a literal default.
- An earlier version created the tables outside dbsp, and you want dbsp to manage them from now on.

## The startup sequence

1. **Create the schema** you converge (`CREATE SCHEMA`); converge never creates it.
2. **At every start:** build a `PgPhysicalModel` for the target schema, then call
   `convergePg(pool, physical, { initialize })`. When the schema has no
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
   every later `convergePg` call, since the ledger's owner is the only role converge admits.
3. **After converge, from a single instance:** create or repair the indexes you manage yourself (see
   [External indexes](#external-indexes)). The ledger lock is released when `convergePg` returns, so
   it does not serialize this step.

The ledger needs PostgreSQL 15 or later.

```typescript
// doctest: real-db-only — initializes and converges a real schema
import { convergePg, createPgPhysicalModel } from '@dbsp/adapter-pgsql';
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
const result = await convergePg(pool, physical, {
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

## What converge applies

- **New tables**, with the indexes, CHECK constraints and foreign keys declared on them, except that
  [owned CHECKs and indexes](#owned-surfaces) are left to their assertion.
- **New sequences.** A sequence is created under its physical name, the declared name mapped through
  `dbCasing` like a table's (`orderNumberSeq` becomes `order_number_seq` under `snake_case`). A raw
  `nextval(...)` default is not rewritten, so it names the physical sequence. When a live sequence
  still carries the raw declared name from an earlier version and the physical one does not exist,
  converge throws before writing anything; the error message gives the schema-qualified
  `ALTER SEQUENCE … RENAME TO …` that fixes it.
- **New columns on tables dbsp already manages**, within the rules below.
- **Adoption** of existing tables and standalone sequences you mark `adopt: true`, or of every
  existing declared one under `initialize: 'adopt-existing'` (see
  [Adopting an existing install](#adopting-an-existing-install)).
- **Index records**: each declared index of a table it manages gets its own ledger record, holding
  the index's identity (see [Index records and removals](#index-records-and-removals)).
- **Removal of an index it manages** once the model stops declaring it.

Apart from removing an index it manages, it does not drop, rename or change existing definitions, it does not add indexes, CHECK constraints
or foreign keys to a table that already exists, and it refuses `replace` and `readdress`, except that
an assert may change an [owned CHECK, index or column type](#owned-surfaces). Owned CHECKs and indexes
on an existing table are left to that assert. It does not create enums or extensions: those the model
uses must already exist. An enum's declared name is its physical PostgreSQL type name under every
`dbCasing`, the name its columns' types refer to, so declare `mood_type` to match a live `mood_type`.

- A foreign key needs both of its tables created by the same call and its referenced columns covered by
  a primary key, a unique column or a declared unique index that is neither partial nor on an
  expression. For an uncovered single-column referencing key, converge creates the model's automatic
  foreign-key index (enabled by default); a declared covering or single-column index suppresses it.
- A new column on a managed table is nullable without a default, or NOT NULL with a boolean,
  finite-number or string literal default (not a function call such as `now()`). A column with a
  default must use a PostgreSQL built-in base type or an enum, whether it is declared by a neutral type
  or by `originalDbType`; a range such as `daterange` is refused. A new column whose type names its schema
  (`originalDbTypeSchema`), as an enum column in a non-public schema does, is refused. Adding a
  column takes an `ACCESS EXCLUSIVE` lock on its table, bounded by a five-second `lock_timeout`.

The tables a call creates and every change on them commit in one transaction: if one of them fails,
none of them remains and the next call starts again from absent tables. A sequence created by the
same call commits on its own and can remain after a failure.

### Index records and removals

Converge drops only an index it can prove it manages: one with its own ledger record whose recorded
identity is the live index's OID.

- **Records.** An index converge creates is recorded when it is created. When converge adopts a table,
  it records each of the table's declared indexes in the same call. For a table that is already
  managed, each declared index with no record of its own is recorded once, on the next call (a
  backfill). An index is recorded only when it is valid and a definition proof matches it: PostgreSQL
  builds a scratch copy of the declared index on a temporary copy of the table, and the two must agree
  on structure, predicate, collations, operator classes and their parameters. An index owned by an
  assert's `owns` is never recorded by converge.
- **Hidden definition differences.** The schema comparison does not see a key's collation, which of
  two operator classes of the same name an index uses, or an operator class's parameters (such as
  `siglen`). The definition proof does. Converge refuses `unsupported-change` when the live index of a
  declared name is valid, is not owned by an assert, sits on a table converge manages or is adopting
  in the same call, and differs from its declaration only in those properties. This covers an index
  with no ledger record at its address and, in apply only, an index whose managed record names
  another OID, on a table already managed under its live identity and not adopted by the call (see
  [Concurrent reindex](#concurrent-reindex)); an adopting call leaves such an index for the next
  call, and an index whose record was released is outside both cases. The way out is to recreate the
  index as declared. An assert's `owns` (an API option, with the admission rules of
  [Owned surfaces](#owned-surfaces)) excludes an index from this check. An index that also differs in
  something else the comparison does not see, such as a key's sort order
  ([#1172](https://github.com/oorabona/db-semantic-planner/issues/1172)), is outside this refusal: an
  index without a record proceeds as if it matched, and one with a managed, stale record is listed
  as not re-recorded.
- **Removals.** An index the model no longer declares is dropped when its record matches the live
  index. An index adopted before index records existed, and still named in its table's recorded
  adoption declaration, is recorded and then dropped in the same call when its live definition still
  matches that recorded entry. Each record and each removal runs in its own transaction, under a
  five-second `lock_timeout`, holding the parent table's lock (`ACCESS SHARE` to record,
  `ACCESS EXCLUSIVE` to drop). A failure or a lock timeout rolls the whole transaction back and leaves
  no ledger record or reservation; the next call retries.
- **Upgrading.** The first check after you upgrade reports the backfill as `adopt_index` steps
  (`would-apply`). If your application refuses to start on `would-apply`, run your `convergePg` apply
  once after upgrading (for astix, `astix migrate`).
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

`REINDEX … CONCURRENTLY` builds a new index and swaps it in, so the index gets a new OID while its
ledger record still names the old one. Plain `REINDEX` keeps the OID. Converge treats an index record
as stale when its address is managed and the OID it recorded is not the OID of the live index of
that name on that table.

- **Declared index.** On a table managed under its live identity and not adopted in the same call,
  and not owned by an assert, apply re-records a stale declared index: it proves the live index
  against its declaration and against the projection it recorded, then appends `adopt-intent` and
  `adopt` with the live OID and the whole definition. The `adopt-intent` declaration is the version 3
  generated postcondition converge's own index creations write, so a later table re-address through
  `dbsp apply` reads it. A re-record is ledger upkeep, not a plan step: it is not in `applied`, in a
  check's `steps`, in the step key lists of `partially-applied`, or in the plan digest. It runs as an
  index record in its own transaction, after the other index records and before the generated
  changes.
- **Reported lists.** A check lists stale declared indexes in `ledgerMaintenance.staleIndexRecords`
  without proving them. An apply lists the indexes it re-recorded in
  `ledgerMaintenance.rerecordedIndexes` and those it did not re-record in
  `ledgerMaintenance.unprovedIndexes`, with the reason: its definition differs from its declaration, no
  longer builds on the table, or differs from the one recorded; it is not valid; its recorded
  projection is incomplete (as after a table re-address); or its declaration cannot be built. A call
  whose only work was re-records returns `no-drift`. `ledgerMaintenance` is present only when a list
  is not empty.
- **Removal.** A stale index the model no longer declares is not re-recorded. Its removal runs the
  removal guards first, so a constraint dependent, the replica identity or a partitioned index still
  refuses `unsupported-change`; otherwise it refuses `unmanaged-object` with the reason that its
  recorded identity is stale. To drop it, declare the index again and converge; once the apply lists
  it as re-recorded (it can instead be listed as not re-recorded), remove the declaration and
  converge again ([#1224](https://github.com/oorabona/db-semantic-planner/issues/1224)).
- **Failure.** A re-record that cannot take its table lock stops the executor before its later steps,
  generated changes included; application steps of the earlier phase stay durable. Nothing is left
  open, and the next call plans again. A re-record that fails while it runs is not listed; it is
  refused with the executor's code: `adoption-refused` when its proof or read-back fails,
  `execution-refused` for any other failure (a lock timeout, an admission refusal), either one
  becoming `partially-applied` after an earlier step committed, and `transport-ambiguous` when its
  COMMIT is not acknowledged. When only re-records committed, both key lists of `partially-applied`
  are empty, and `ledgerMaintenance.rerecordedIndexes` and `detail` say what happened.
- **Check and apply differ in two places.** A stale declared index that differs from its declaration
  only in a hidden property is listed by a check, which proves nothing, and refused by an apply. A
  step that fails while executing exists in apply only.
- **Deparse bound.** The recorded `keyDefinitions` and `predicate` are PostgreSQL's deparse under the
  session's `search_path`. A record written under one path and read under another can differ in text;
  the index is then listed as differing from the one recorded.
- **Re-address bound.** An index whose last record is a table re-address identity has no recorded
  projection, so it stays listed as not re-recorded.
- **Rollback bound.** A binary older than this change reads a re-recorded chain as an
  `invalid-lifecycle-edge` for that index, and neither manages nor drops it until it is upgraded.
- **Record formats.** Converge records an index it creates or re-records with its whole definition.
  Records written by `dbsp apply`, or by converge before this change, keep their shorter projection
  until the index is re-recorded.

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
  stays `no-drift`). When the model drops the declaration, the live index is handled like any other
  removal: dropped if its table's recorded adoption declaration names it and its definition matches.
- An invalid live index with no record of its own. An index converge already manages is dropped even
  when it is invalid, because its record proves it.
- An index released with `dbsp release`.
- Two indexes whose definitions were swapped.

Converge never plans the removal of an index the comparison accepts: an index the model implies as a
foreign key's automatic index, or an index that became a constraint's index.

## Results

| `result.kind` | Meaning |
|---|---|
| `no-drift` | Nothing to apply for the declared tables, sequences and enums, every `once` [application step](#application-steps) recorded, and every `assert` healthy. It describes the plan: index re-records, if any, are reported separately in `ledgerMaintenance`. |
| `applied` | Every planned step committed; `applied` lists their change kinds (`adopt_table`, `adopt_sequence` and `adopt_index` for adoptions, `drop_index` for a removal), followed by `application-step:<id>` for each application step that recorded a run. It names no re-record. |
| `partially-applied` | The steps in `completedStepKeys` committed; those in `notStartedStepKeys` did not commit (a step whose transaction rolled back is listed there too). `detail` says why. Both lists cover generated and adoption steps only, not re-records: `before-generated-ddl` application steps that already ran stay committed and are not listed. |
| `transport-ambiguous` | The connection was lost while a COMMIT was in flight. The next call observes whichever state PostgreSQL holds. |

`no-drift`, `applied` and `partially-applied` carry `ledgerMaintenance` when an apply re-recorded a
stale index record or did not re-record one: `{ rerecordedIndexes: [{ table, index }],
unprovedIndexes: [{ table, index, reason }] }`, sorted by table then index name (see
[Concurrent reindex](#concurrent-reindex)).

## Checking without applying

`convergePg(pool, physical, { mode: 'check' })` takes the ledger lock, runs the checks and
planning refusals an apply runs before it starts executing (except the definition proof of a stale
declared index, see [Concurrent reindex](#concurrent-reindex)), and returns without executing:

| `result.kind` | Meaning |
|---|---|
| `no-drift` | An apply would find nothing to do in the plan. Stale index records an apply would try to re-record are listed in `ledgerMaintenance.staleIndexRecords`. |
| `would-apply` | `steps` lists, in execution order, the steps an apply would run, re-records left out. A generated or adoption step has `stepKey`, `kind` (a change kind, `adopt_table`, `adopt_sequence` or `adopt_index`), `address`, and the `table`, `column` and `details` of its change; an `adopt_index` step has `table`, `details` (`Adopt index <name>`) and `dependencyOrder`. An [application step](#application-steps) has only `kind: 'application-step'`, its `id`, `step` (`'once'` or `'assert'`) and, for an assert, `inspected`. `planDigest` identifies that plan. |

Before executing, a check refuses as an apply would (`busy`, `ledger-absent`, `database-read-only`,
`unsupported-change`, …), for the checks common to both modes, with two differences described under
[Concurrent reindex](#concurrent-reindex): a check lists a stale declared index that an apply may
refuse, and a step can fail only while an apply executes. It never creates a ledger: with no ledger it refuses
`ledger-absent` whatever `initialize` says. With a ledger, `initialize: 'adopt-existing'` lists the
adoptions an apply would run. It commits nothing: the comparison's scratch DDL runs in a transaction that
is rolled back, which is why a read-only target is refused, and the ledger is unchanged. Its answer
holds for the moment it was taken: another session can change the database before your next apply,
and checks the executor makes only while executing, such as re-verifying an adopted table when it
claims it, can still refuse that apply. The options type is `ConvergePgCheckOptions` and the result type `PgConvergeCheckResult`;
[ADR 0008](https://github.com/oorabona/db-semantic-planner/blob/main/docs/adr/0008-convergence-program.md)
records the decision.

## Application steps

Work the model cannot declare (a backfill, a function or trigger you maintain yourself, dropping an
obsolete table) goes in `steps`, and converge runs it under its lock and records it in the ledger.
A step must not create or change what converge compares on a declared table: its columns, keys,
foreign keys, CHECK constraints and indexes (other than [owned surfaces](#owned-surfaces) and
[external indexes](#external-indexes)). The next call would compare an unowned difference against
the model and refuse `unsupported-change` before any step runs. Functions, triggers, data, and
tables the model does not declare are outside the comparison.

```typescript
// doctest: skip — illustrates the option only
await convergePg(pool, createPgPhysicalModel({ mode: 'logical', model, schema: 'app' }), {
  initialize: 'adopt-existing',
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
});
```

- A `once` runs the first time and is recorded with its `digest`; later calls skip it. Changing its
  body needs a new `id`: the same `id` with another `digest` refuses `application-step-changed`.
- Every apply call inspects each `assert` by the time its phase comes. When it answers
  `'unhealthy'`, converge runs `apply`, inspects again, and records the run only if the database is
  now healthy; otherwise it refuses `application-step-failed`. A check inspects an assert only when
  nothing else is pending (see below).
- `phase: 'before-generated-ddl'` runs before converge's first generated DDL change,
  `'after-generated-ddl'` after the last one. Steps run in the order given within a phase.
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
  connection's own entries, so `current_schema()` is `options.schema` and an unqualified
  `CREATE TABLE` or `CREATE FUNCTION` lands there whatever the pool's default is. Unless the
  connection's own `search_path` names `pg_catalog` explicitly, PostgreSQL searches it first, so a
  built-in name wins over a same-named object in `options.schema`; when it is named explicitly, it is
  searched at that position.
  Otherwise a name that exists in `options.schema` resolves there and a session temporary table
  cannot shadow it; a name absent from it continues down the path, like any query your application
  runs with that path, so schema-qualify names that live elsewhere. A schema literally named `$user`
  cannot be a converge target: `convergePg` refuses a schema the DDL renderers cannot write.
- `lockTimeoutMs` and `statementTimeoutMs` set PostgreSQL's `lock_timeout` and `statement_timeout`
  in the transactions that run the step's `inspect` or `apply`, so they limit each lock wait and
  each statement there, converge's ledger statements included. They do not limit how long the
  callback takes overall. Converge's planning admission runs without them.
- Use `SET LOCAL`, not `SET`: session-level effects (`SET`, `SET ROLE`, `LISTEN`, `PREPARE`,
  temporary tables, session advisory locks) are not part of the step and can affect the rest of that
  converge call. Converge closes its connection instead of returning it to the pool whenever a step
  ran, so they never reach your application's queries. `tx` is valid only until the callback returns.
- An error in a step rolls it back and records nothing; converge stops with
  `application-step-failed`, and what committed before stays committed. The next call retries it.
  If the connection is lost while the step's `COMMIT` is in flight, the result is
  `transport-ambiguous` instead: the step may or may not be recorded, so run converge again and let it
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

A refusal throws `PgConvergeRefusalError`: `refusal` names the case and `detail` explains it;
`changes` carries planning context and can be empty. A `create_index` or `drop_index` change includes
`index` whenever its index has a name: always for a live index and for a model built in `mode: 'logical'`,
which names every index; a `mode: 'physical'` snapshot passes its own names through, absent ones included.
An error raised before execution starts — an
invalid model, a connection failure, a database error while planning — is thrown as it is, except a
database error inside an `initialize` preflight scope (a missing privilege, for example), which
becomes `initialization-refused` with the error in `initialization.detail`, and an error in an
application step's `inspect` or `apply`, or while rendering an owned CHECK's state, which becomes
`application-step-failed` naming the step. A rendering failure carries the original error as
`cause` and, when it has a SQLSTATE, reports that SQLSTATE and PostgreSQL message in `detail`; an error thrown by `inspect` or `apply` is reported by its message in `detail`. A failed cleanup of
that rendering scope destroys the session: during planning only the rendering scope is rolled back
and no step ran; during execution the step transaction rolls back as for any `application-step-failed`. A failure
during execution becomes an `execution-refused`, `adoption-refused` or `application-step-failed`
refusal, or a `partially-applied` or `transport-ambiguous` result.

| `refusal` | Meaning |
|---|---|
| `invalid-options` | `mode` is not `'apply'`, `'check'` or absent, `initialize` is not `'never'`, `'pristine'`, `'adopt-existing'` or absent, a step is malformed (duplicate or empty `id`, empty `digest`, unknown `phase`, `scope` other than `'schema'`, a timeout that is not a whole number of milliseconds from 1 to 2147483647, or a missing `inspect` or `apply`), `owns` is malformed, duplicated, undeclared, in the wrong phase, reserves a foreign-key unique key, or runs a CHECK owner before another column-type owner for the same table, or `externalIndexes` is malformed, duplicated, names an undeclared table, or names a declared index. |
| `application-step-changed` | A `once` step already recorded under its `id` is declared with another `digest`. Give the changed step a new `id`. |
| `application-step-failed` | A step's `inspect` or `apply` threw, owned CHECK state rendering failed, an `assert` stayed unhealthy after `apply`, or a step timed out. It names the step and carries the original rendering error as `cause`; failed rendering-scope cleanup destroys the session. During planning only that scope is rolled back and no step ran; during execution the step transaction is rolled back and not recorded. |
| `ledger-absent` | The schema has no ledger and `initialize` is `'never'`, or the call is a check: pass `initialize`, or run `runPgReinitializePreflight`. |
| `initialization-refused` | `initialize` could not create the ledger: under `'pristine'` a declared table or sequence already exists, or the schema does not exist, or the role lacks a privilege. `initialization` carries the failing home, a refusal code, the step and the detail; the `'pristine'` guard's code is `pristine-live-relations`, other failures carry the preflight's code. The schema's ledger is created only after `dbsp_meta` is ready, so a refused `dbsp_meta` leaves the schema without a ledger and the next call refuses again; a refusal of the schema itself can leave `dbsp_meta` prepared, which the next call reuses. |
| `incompatible-ledger` | The schema's ledger fails its currency check; `detail` gives the reason. |
| `unsupported-server` | PostgreSQL is older than 15. |
| `database-read-only` | The target refuses writes (a standby, or a session whose transactions are read-only); converge checks this before comparing and writes nothing, even when the model already matches. A target that becomes read-only after that check and before converge's first write is reported `execution-refused`, with the reason in `detail`; after earlier steps committed, the result is `partially-applied`. |
| `busy` | Another converge call or transition writer holds the schema's ledger lock, or every open claim belongs to a run still executing. Retry after a delay. |
| `recovery-required` | Earlier runs left open claims. Reconcile each run in `runIds` with `reconcilePgTransitionRun(pool, runId)` (the pool must allow two connections) or `dbsp reconcile --db <database> <run-id>`; `busyRunIds` lists runs still executing. `executionIds` lists claims no readable journal run explains; no public operation resolves a claim by execution id, so they need the ledger owner. Call converge again once no claim is open. |
| `unsupported-change` | The model asks for a change converge does not apply, including the removal of an index converge does not drop (see [Index records and removals](#index-records-and-removals)). For a declared index refused for a hidden definition difference, recreate the index as declared. Otherwise plan it with `dbsp plan` and `dbsp apply`, or change the model. |
| `unmanaged-object` | A live object at an address converge would manage is not managed by dbsp: an existing table or sequence, an object created while converge was running, or an index whose removal converge cannot prove it manages. `dbsp migrate` exits 75 for it. |
| `unmanaged-parent` | A change targets a table dbsp does not manage. |
| `concurrent-drift` | A declared object disappeared while converge was planning. |
| `adoption-refused` | An index record or re-record whose proof or read-back failed in its own transaction (a hidden definition difference of a declared index is refused earlier, at planning, as `unsupported-change`), or a table or sequence marked `adopt: true`, or treated as marked under `initialize: 'adopt-existing'`, could not be adopted. With an unknown ledger state, it is absent or differs from its declaration; a sequence is also refused when it is owned by a column (`OWNED BY`, serial or identity), is not `bigint` with cache 1, or is declared in another schema. An object already managed under the same catalogue identity is skipped, and its drift follows the ordinary rules (for example `unsupported-change`). Any other ledger state is refused, which includes a managed object that was dropped and recreated; converge offers no way to take over a table or sequence; a declared index taken over after a concurrent reindex is described under [Concurrent reindex](#concurrent-reindex). |
| `execution-refused` | The executor refused or failed a step; `detail` says why. |

## Adopting an existing install

If an earlier version of your application created its tables without dbsp, `convergePg` refuses
them as `unmanaged-object`. Two ways take them into management:

- `initialize: 'adopt-existing'` at every start. On every call, each declared table and standalone
  sequence that exists in the schema is treated as marked `adopt: true`, and each one that does not
  exist is created, whatever its declared flag. A call that stops part-way resumes on the next start.
  A table someone creates later outside dbsp with exactly its declared shape is adopted rather than
  refused.
- One pass in which the model marks each table `adopt: true`, then drop the flag. The rules below
  apply to both ways:

- A table is adopted only if it exists, its ledger state is unknown, and it matches its declaration
  exactly, columns, types, defaults, keys and indexes included (after [External indexes](#external-indexes)
  masking and [Owned surfaces](#owned-surfaces) masking: owned CHECKs, owned indexes and owned column
  types are masked). A mismatch found while planning refuses
  `adoption-refused` before any adoption step runs. A table that passes these checks is still refused
  `unsupported-change` when one of its declared indexes has a hidden definition difference (see
  [Index records and removals](#index-records-and-removals)). In both refusals,
  `initialize: 'adopt-existing'` may already have created the ledger.
- Each table is adopted in its own transaction. A table that changes while its adoption runs is
  refused, and tables adopted earlier in the same call stay adopted; the next call skips them.
- A table that is already managed is never adopted again, with `adopt: true` or
  `adopt-existing`: its model changes converge like those of any managed table.
- Adopting a table also records each of its declared indexes, in the same call (see
  [Index records and removals](#index-records-and-removals)).
- Without `adopt-existing`, `adopt: true` on a table that does not exist is refused, so do not set it
  on a fresh install.
- An install that lags the model, for example a missing column, must be brought to the model before
  the adoption pass.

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
- `adopt: true` kept on a sequence that is already managed is a no-op. Only `convergePg` and
  `dbsp migrate` adopt sequences; `dbsp plan` and `dbsp apply` refuse a sequence marked `adopt: true`.

```typescript
// doctest: real-db-only — adopts a table created outside dbsp
import { convergePg, createPgPhysicalModel, runPgReinitializePreflight } from '@dbsp/adapter-pgsql';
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
await convergePg(pool, createPgPhysicalModel({
	mode: 'logical',
	model: schema(tables, { legacy_notes: { adopt: true } }).model,
	schema: 'converge_guide',
}), {
});

// Every later start omits adopt.
const result = await convergePg(pool, createPgPhysicalModel({
	mode: 'logical', model: schema(tables).model, schema: 'converge_guide',
}));
if (result.kind !== 'no-drift') throw new Error(`expected no-drift, got ${result.kind}`);
```

## External indexes

Some indexes cannot be declared in the model, for example indexes with extension-specific options.
Create them yourself after `convergePg`, and name them so converge leaves them alone:

```typescript
// doctest: skip — illustrates the option only
await convergePg(pool, createPgPhysicalModel({ mode: 'logical', model, schema: 'app' }), {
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

## Running alongside `dbsp apply`

`convergePg` and `dbsp apply` take the same ledger lock without waiting. On the same schema at the
same time, a `convergePg` call that finds the lock taken refuses `busy`, and a `dbsp apply` run stops
at the contested step with `execution-failed`, or `partially-applied` after earlier steps. Run them
one after the other.
