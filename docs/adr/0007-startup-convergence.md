# ADR 0007: Startup Convergence

## Status

Accepted (2026-09-28). It records the decisions taken on #769 (issuecomment-5840677018,
issuecomment-5858590586, issuecomment-5860057918) and shipped in #805, #808, #809, #811, #812,
#813, #814 and #816, and the `dbsp migrate` command #769 names. It supersedes three rules of ADR
0006, named in "What ADR 0006 no longer says".

Superseded in part by #1133 and #1146: the rule that indexes and foreign keys are added only to
tables the same call creates ("It admits only startup-safe additions", the paragraph after its list,
"The tables a call creates commit atomically" on admission by ledger provenance, and the
consequence on a new index, CHECK constraint or foreign key on an existing managed table). Converge
now builds a declared index on an existing managed table when the caller opts in, and adds a foreign
key on an existing managed table as a `NOT VALID` addition followed by its validation (the addition
alone when declared `notValid: true`); the converge
guide carries the rule. Still in force: every step is transactional, converge runs are not
journaled, and CHECK constraints on existing tables stay refused.

ADR 0009 establishes the physical model as the schema and naming authority. The current call is
`migratePg(pool, program, options)`. See the [startup migration guide](https://oorabona.github.io/db-semantic-planner/guide/migrate).

## Context

An application that owns its schema must bring the database to its declared model at every start,
in-process, with no operator reviewing a plan. ADR 0006 gives managed DDL one path, `dbsp apply`,
which persists a run, presents it and executes on confirmation, and it deleted `migrate`. An
application therefore had no managed way to create its tables on a fresh install, add a column on
upgrade, or take ownership of tables an earlier version created outside the ledger.

## Decision

### `convergePg` is a second entry point to the one executor

`convergePg(pool, model, options)` compares the declared model with the live schema on a
lock-holding connection, builds a generator manifest, and executes it through the same executor and
outcome protocol as `dbsp apply`: token-gated managed DDL, a ledger claim and terminal per step. It
differs from `dbsp apply` in what it admits and in what it records: planning and execution happen in
one call, nothing is written to the transition journal, and every call plans again from the live
database.

### `dbsp migrate` is its command-line entry point

`dbsp migrate <schema-file> --db <url>` loads the schema file and calls `convergePg` with `--schema`,
the file's `dbCasing` export and each `--external-index <model-table:index>`, then reports the result or
the refusal as a named outcome with its own exit code. It asks for no confirmation and has no dry run:
`convergePg` plans and executes in one call, and the reviewed path stays `dbsp plan` then
`dbsp apply`. Exit codes that mean the same as one of `dbsp apply`'s reuse its number. ADR 0008 adds
a check mode to `convergePg` that plans without executing; `dbsp migrate` does not expose it.

### It admits only startup-safe additions

- Tables and sequences that do not exist yet; a sequence's physical name is its declared name mapped
  through `dbCasing`, as a table's is (#803).
  Indexes, CHECK constraints and foreign keys only on tables created by the same call. A foreign key
  also needs both of its tables created by the call, its referenced columns covered by a primary key,
  a unique column or a declared unique index that is neither partial nor on an expression, and, for a
  single-column key, a declared index on its referencing column: any single-column index on it, or a
  primary key or btree index without expressions whose first column it is, non-partial (#830) or
  limited to `<column> IS NOT NULL` on a key of a built-in type (#2348). DDL generation adds an
  automatic index for the foreign key unless such a primary key, unique column or btree index covers it.
- Columns added to managed tables: nullable without a default, or NOT NULL with a boolean,
  finite-number or non-function string literal default; a defaulted column's type must be a
  PostgreSQL built-in base type or an enum.
- Indexes the caller manages itself, named in `externalIndexes`, are never dropped and are not
  reported as drift.
- Index records and the removal of an index converge manages (#1128). A declared index of a managed
  table whose live index matches its declaration gets its own ledger record, holding its OID: when
  converge creates it, when converge adopts its table, or once, by a backfill, when it has no ledger
  event of its own (a table adopted before index records existed, for example). The guide lists the
  declared indexes that stay unrecorded. An index the model
  no longer declares is dropped when its record's identity is the live index's; an index still named in
  its table's recorded adoption declaration and matching that entry is recorded and then dropped in the
  same call. A backfill proves an index by its name and a definition PostgreSQL builds and compares,
  not by a recorded OID; an index dropped and recreated identically before its backfill passes that
  proof, which is the stated bound. A removal is refused when a constraint depends on the index, when
  it is the replica identity or a partitioned index, or when a declared index with the same definition
  lacks its own matching index.

Everything else — other removals, changes to existing definitions, indexes, CHECK constraints or foreign
keys on an existing table, `replace`, `readdress` — is refused while planning, before converge writes
anything.

### The tables a call creates commit atomically

The `create_table` steps of a call and every change on those tables run in one transaction: a
failure rolls back their DDL, claims and terminals together, so the next call starts from absent
tables. A sequence created by the same call commits on its own and can remain after a failure.
Admitting indexes, CHECK constraints or foreign keys on an existing table by ledger provenance was
rejected: a table's catalogue identity is its OID, which proves neither emptiness nor unchanged shape.

### Its runs are not journaled, and it never starts over another writer's open claim

Every step converge emits is transactional, so an interrupted call leaves no open claim. An index
record or an index removal runs as one transaction too, holding the parent table's lock under the
transition `lock_timeout`, with its claim, its DDL, its read-back and its terminal; the reviewed
`dbsp apply` removal path, which sends its DDL after committing an `executing` event, is not used. Recording
its run would keep evidence no recovery reads. Before comparing, converge refuses while the target
schema's ledger has a live reservation: `busy` when every reservation belongs to a run that still
holds its lock, `recovery-required` otherwise, carrying the run ids to reconcile
(`reconcilePgTransitionRun` or `dbsp reconcile`), the runs still executing, and the executions no
readable journal run explains.

### The ledger and journal come from a separate preflight

Converge requires the schema's ledger and refuses `ledger-absent` without it, unless ADR 0008's
`initialize` option asks it to create an absent ledger through the same preflight code.
`runPgReinitializePreflight` creates and owns the ledger and the transition journal, and converge
runs as the same PostgreSQL role, so it can read the journal. The ledger requires PostgreSQL 15
(`unsupported-server` below it).

### A target refusing writes is refused before comparing

After its ledger checks and before comparing, converge classifies the target with the classifier
every managed writer uses and refuses `database-read-only` on a standby or a read-only session, as
ADR 0006 requires. It does so even when the model already matches: the comparison canonicalizes
expressions with scratch DDL that a read-only target rejects, so converge cannot establish `no-drift`
there. A target that turns read-only after that check and before the first write is reported
`execution-refused`, and `partially-applied` after earlier steps committed: the outcome protocol
reduces the typed error to a refusal reason before converge sees it, and carrying the type through
the protocol is not done.

### Adoption is declared by the caller's model

A table the model marks `adopt: true` is taken into management when it exists, the ledger projects
its address as unknown, and it matches the declaration after `externalIndexes` masking, using the
comparison converge plans with, re-run on the locked session inside the adoption claim. The table may
lack columns, indexes and foreign keys that converge would add to a table it manages (#2052): the
record holds the declaration without them, the claim refuses unless exactly those parts are missing,
and the same call adds them after its adoptions. This lets a restored database start on a newer
model. Any other mismatch found while planning refuses before any adoption or addition, as
`adoption-refused` or with the refusal a managed table gets; the ledger may have been initialized by
then. Each table is adopted in its own transaction, so a table that changes while its adoption runs is refused after
earlier tables of the same call were adopted; the next call skips those. The caller sets `adopt` for
the one pass over an existing install and omits it afterwards. ADR 0008 adds a standing alternative:
under `initialize: 'adopt-existing'`, every declared table and standalone sequence that exists is
treated as marked on every call, whatever its declared flag, through the same admission and checks.

A sequence the model marks `adopt: true` is adopted the same way when it is standalone (no
`OWNED BY`, serial or identity link), `bigint` with cache 1, in the target schema, and its start,
increment, minimum, maximum and cycle match the declaration (#831). Its current value is never read.
The match is observed on the claimed session before commit; PostgreSQL offers no lock for a sequence,
so an `ALTER SEQUENCE` in between is not excluded. Type, cache and ownership are admission
constraints, not managed drift. Only `convergePg` adopts sequences: a generator plan (`dbsp plan`,
`dbsp apply`) refuses a sequence marked `adopt: true`.

## What ADR 0006 no longer says

**"Managed DDL has one apply path."** Managed DDL has one executor and outcome protocol, reached
from two entry points: the reviewed `dbsp apply`, and `convergePg`, which admits only the additions
and adoptions above.

**Adoption's grant "belongs in the reviewed plan."** Through `convergePg`, the grant is the caller's
`adopt: true` declaration, compared and re-verified as above; no plan is presented for review.
`dbsp apply` still presents table adoption in the reviewed plan and refuses sequence adoption;
`dbsp migrate` passes the schema file's `adopt: true` to `convergePg` without one.

**"`migrate` is deleted with `push`."** The file-based `migrate apply` and `migrate rollback` stay
deleted with their migration files. The name returns as `dbsp migrate`, the command-line entry point
to `convergePg`.

## Consequences

- Converge holds the schema ledger's session lock for its whole call, and transition writers take
  that lock without waiting, so a `dbsp apply` run that reaches its next ledger transaction while
  converge runs stops at that step (`execution-failed`, or `partially-applied` after earlier steps),
  and `dbsp reconcile` resolves it; application instances starting together make one another's
  `convergePg` refuse `busy`. This is kept: an application start is never blocked by an apply run,
  and the two are run one after the other on a schema (#769 issuecomment-5874396889). Supporting both
  at once would take an admission gate, a shared session lock each apply run holds for its whole
  execution and `convergePg` takes exclusively without waiting, so an application start would refuse
  `busy` while an apply run holds it.
- An install whose tables lag the model cannot be adopted as it is: adopting a table and then adding
  its missing columns is not offered.
- A new index, CHECK constraint or foreign key on an existing managed table is refused; the caller
  plans it through `dbsp apply`, or creates an index itself and names it in `externalIndexes`.
- `dbsp plan`, `dbsp apply` and converge decide an adoption with one comparison: canonicalized, under
  the declared `dbCasing`, and repeated after the adoption claim opens. A generator plan persists its
  `dbCasing` when it is not `preserve`, so `dbsp apply <run-id>` re-checks under the casing it was
  planned with.
- Recording converge runs is revisited when converge emits a non-transactional step or a claim can
  outlive its transaction, when a caller needs to resume a converge run after a crash, or when mapping
  an execution id to a durable converge run becomes necessary for recovery or audit.
