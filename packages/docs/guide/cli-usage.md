---
title: CLI Usage
---

# CLI usage

`dbsp` reaches one managed DDL executor from two commands. The reviewed path is
plan a change, then apply it: a no-argument `apply` creates, persists, and
presents a fresh managed run, and an `apply <run-id>` executes exactly that
replayable recorded run. `dbsp migrate` applies supported startup changes from a schema file
without review. These include additions, eligible columns becoming nullable, declared adoptions,
and maintenance of managed indexes. There is no migration-file `apply` or `rollback` workflow.

## Managed workflow

| Command | Purpose |
| --- | --- |
| `dbsp plan` | Compare declared and live state, prove a managed plan, and record it. |
| `dbsp apply [run-id]` | Present and execute one replayable managed plan; without an id it persists before presenting. |
| `dbsp inspect [address]` | Read the ledger and live state without repairing it. |
| `dbsp reconcile <run-id>` | Classify a previously recorded run against live state. |
| `dbsp release <address>` | Release managed authority when its safety checks permit it. |
| `dbsp preflight --reinitialize` | Check and explicitly reinitialize a managed ledger when allowed. |
| `dbsp migrate <schema-file>` | Apply startup schema changes on PostgreSQL. With `sqlite:<path>`, check by default and apply with `--apply`. |

```bash
dbsp plan ./schema.ts --db "$DATABASE_URL" --schema "$DBSP_SCHEMA"
# Run the recorded id and digest printed by the preceding command.
dbsp apply "$RUN_ID" --db "$DATABASE_URL" --plan-digest "$PLAN_DIGEST" --accept operation-pack-semantics --accept external-ddl-exclusion
dbsp inspect table:users --db "$DATABASE_URL" --schema "$DBSP_SCHEMA" --format json
```

`--dry-run` on no-argument `apply` does not persist a run. Keep the run ID and
digest printed by `plan` or `apply`: a recorded `apply <run-id>` is available
only for replayable runs. A declined removal is not replayable; re-plan it when
you are ready to proceed. `--yes` accepts the presentation step.

A replay skips a creation when dbsp recorded the same creation at its address, and still checks the object's identity
and, for indexes, columns, CHECK constraints and table columns, its definition; a change made by hand to another kind
of object is not seen: `dbsp plan` and `dbsp verify` compare the schema with the database. When another declaration
created the object, the replay refuses the address as occupied: plan again, and a new plan does nothing where the
database already matches. Two declarations that generate different statements are two declarations, even when
PostgreSQL ends in the same state, such as a sequence with and without `incrementBy: 1`. Only what is recorded at the
object's own address counts: a constraint added later to a column is recorded at the constraint, so the column's
creation is still compared. When the two creations cannot be compared (a plan stored or an object created before dbsp
recorded creations, a plan and an object recorded under different digest formats, an object created by `dbsp migrate`
or `migratePg`, or one whose own address records an alteration, an adoption or a re-addressing since dbsp created
it), the replay keeps its identity and definition checks, and when they pass, a line names each creation it skipped;
`--format json` lists them in `result.unverified`. A foreign key index that dbsp adds by itself in a step of its own
records nothing to compare: its checks alone decide, without a line. One created with its table is part of the
table's creation, and is compared with it.

A table declared `replace: true` is replaced by a reviewed `DROP TABLE` then
`CREATE TABLE` from its declaration: run no-argument `apply` with
`--replace <table>` and `--accept destructive-plan-accepted:<digest>` from the
presented plan. The replacement keeps nothing the declaration does not hold,
such as grants or objects dbsp does not declare. When `apply` plans a
replacement, it refuses it if the declared table also carries foreign keys,
indexes, CHECK constraints, UNIQUE constraints over several columns, comments,
row-level security or policies, which that `CREATE TABLE` does not create, and
names each one: remove `replace: true` and let the plan change the table (to re-create it, drop the
table first). It also refuses a replacement whose columns `dbCasing` renames,
and one of a table another declared table has a foreign key to, since
`DROP TABLE` would break it. `apply` does not create comments, row-level
security or policies on any table.

A table declared with `readdress: { from: { name: 'employees' }, to: { name: 'staff' } }`
under its new name `staff` is renamed by no-argument `apply`, with its rows. The run
holds nothing else: `apply` refuses, before it changes anything, a run that also changes
another object, a directive whose source is still declared, a second re-address
(rename two tables with one `apply` each; a directive whose target is present and source
absent, as after a completed move, is named, to be removed or applied alone first), a target that is not the table the directive is declared on, and a move to
another database. A re-address handles the address only. The declared columns are
checked against the table (names, order, types, nullability, defaults, identity, and
collation where the declaration names one) and a difference is refused; other differences of the table are not compared: the
result says so in one line, in the text and as `notice` in the JSON. Remove the
directive and run `apply` again to compare them. The table keeps the names of its
indexes and constraints. For a foreign key's index created with the table, which dbsp
does not record on its own, that next `apply` creates `idx_staff_area`, then stops
before removing `idx_employees_area` and does not remove it: drop the old index
yourself once the new one exists. An index dbsp records on its own (one `migratePg`
adopted, for instance) moves with the table and stays recorded under its name. Its
record at the new name observes only its kind and name, so after a `REINDEX CONCURRENTLY`,
a `migratePg` apply that reaches its re-record proof lists it as not re-recorded, its recorded
projection being incomplete (see [Concurrent reindex](./migrate#concurrent-reindex)).

No-argument `apply` refuses, before it changes any table, a plan that removes
or replaces a foreign key the database has, and names the constraint: run a
reviewed manual migration for it, then plan again. A change of its match type,
of the columns `ON DELETE` changes, of its timing or of its enforcement counts as
a replacement. `dbsp verify` names both values of each: its issue has the type
`fk_on_delete_mismatch` when `ON DELETE` differs, `fk_definition_mismatch`
otherwise. An ordinary foreign key that the database does not enforce and the
schema does is reported as `fk_not_enforced`, with the statement that
repairs it, and as `fk_name_mismatch` if its name differs too; verify again after the
repair to read the other differences. A temporal
foreign key (`PERIOD`) that the schema does not declare, on a table it declares,
is no change to apply; `verify` gives it a warning, `fk_temporal_undeclared`.

`verify` also gives an error, `fk_name_mismatch`, for a foreign key whose name in the
database is not the [declared one](/guide/schema-versioning#keys-and-foreign-keys). It gives the statement
that renames it, or says that another constraint of the table has the declared name. `plan` and `apply` ignore that difference. The text output doubles
each backslash of a name; copy the statement from the `--json` output then.
When another constraint of the table has the name of a foreign key to add,
`verify` gives the error `fk_name_taken` and `apply` refuses the plan. Both do the same, with the error
`fk_ambiguous`, when several foreign keys that differ have the columns and the reference of the declared
one and none has its name.

A schema cannot declare the options of a primary key, or of a UNIQUE constraint on one column:
`DEFERRABLE`, `INCLUDE`, `NULLS NOT DISTINCT` and `WITHOUT OVERLAPS`. When the schema declares
the key and the database has it with some of these options, `verify` gives the warning `key_option_mismatch`.
`plan` and `apply` ignore this difference.

`dbsp introspect` writes the
[attributes of each foreign key](/guide/schema#foreign-key-attributes), except a
temporal one, which it leaves out with a warning. It also writes the exact type of the
columns, the CHECK constraints, the enums and the sequences that no column owns. A
warning names each of them that
[the schema does not declare](/guide/schema#names-in-an-introspected-schema).
Read the warnings before `apply`: some say that a comparison with the file proposes to
remove an object that is left out. Others name what the file cannot say, such as triggers,
policies, partitions, generated columns or a view. `generate ddl` creates an ordinary
table for each view that the file declares: [the whole list](/guide/schema#names-in-an-introspected-schema).

The file is a starting point to complete. Its first lines repeat all the warnings of the
export. `verify` can report what the file does not declare, and `apply` can change or
remove it, so run `verify` before `apply`. Export with a role that can read all the facts,
such as the owner: a warning does not name a table on which the role has no privilege.

You can create the tables in another PostgreSQL schema from this file, with their enums and
sequences. That schema must exist. Some items can still use the schema that was read, such as a default that calls a
function of it. The file lists them in `boundTo`, and the commands refuse another schema until
[you have handled each one](/guide/schema#names-in-an-introspected-schema).

`introspect` reads columns and keys from the PostgreSQL catalogue, so a role with privileges on
some columns of a table gets every column of it, its whole primary key, and its foreign keys to
the tables that are read too. It
warns for each table with columns that the role cannot select, and names them. A table stays out
when the role neither owns it nor holds `SELECT`, `INSERT`, `UPDATE` or `REFERENCES` on it or on
one of its columns. When the server refuses a catalogue, `introspect` stops
with PostgreSQL's message, which names it (`permission denied for table pg_attribute`).

For `plan`, no-argument `apply`, and `preflight --reinitialize`, dbsp creates
one PostgreSQL physical model from the loaded schema file, its `dbCasing`, and
the target schema. The resulting physical names are used for declarations and
transition planning; commands do not remap declared names themselves.

`apply` adds a [UNIQUE constraint over several columns](/guide/schema#unique-constraints-over-several-columns)
that a managed table lacks, before the foreign keys that need it, and refuses one
that differs from the database. `plan` stores no plan while such a constraint is
missing, different or not declared, and names it. `verify` reports the first two as errors
(`missing_unique_constraint`, `unique_constraint_mismatch`).

`apply` removes such a constraint when the schema does not declare it: this is a
destructive change of the presented plan, to accept with
`--accept destructive-plan-accepted:<digest>`. It refuses to remove one that dbsp
does not manage, such as a constraint added by hand, one that partitions have a copy of,
and one that is the replica identity of its table. `verify` reports it as information
(`missing_unique_in_schema`). Before the first `apply` on an existing database,
write the schema with `dbsp introspect`, or add the constraints you want to keep to
`uniqueConstraints`.

PostgreSQL removes the partitions of a table with it. `apply` refuses, before it changes any
table, a plan that removes a table with partitions when dbsp does not manage it, or when the plan
does not remove each of its partitions first, or dbsp does not manage one of them. The refusal
names the table with partitions when dbsp does not manage it; otherwise it names the partition and
gives the statement that detaches it. The text output doubles each backslash of a name; copy the
statement from the output of `--format json` then. To keep the partition, detach it, keep it in the
schema file if it is in the same PostgreSQL schema, without `replace: true`, then run `apply` again.
`apply` reads the partitions again just before it removes the table: when it finds a new one, it
stops there, and the changes already made stay. Do not attach partitions while `apply` runs: one
that is attached after that last read goes with the table.

A column removed from a table also goes from its partitions, and from a table that has the column
only because it inherits it. `apply` refuses the removal, and names the object, when such a table
has on that column its own index or its own constraint other than `NOT NULL`, or when a view reads
the column by its name from that table. Remove that object first. `apply` also refuses the removal
when the column is in a partition key, or when a generated column reads it. It reads all this just
before it removes the column: do not change these tables while `apply` runs.

By default, `introspect` writes `user_name` as `userName`, and `dbCasing: 'snake_case'`
gives `user_name` back. Some database names do not come back: `"userName"` also
becomes `user_name`, `"Accounts"` becomes `accounts`, and `account_i_d` becomes
`account_id`. When the new name belongs to another column of the table, or to
another table, view or sequence of the schema, exported or not, `introspect` writes
no file and names both. Otherwise it writes the file and warns, because a query
cannot read such a table or column. Export with `--db-casing preserve` to use these names.

A foreign key between two exported tables gives a relation to each of them, named after
its first column and its table: `author_id` in `posts` gives `author`, and `author_posts`
on the other table. When another foreign key could take the same name, neither gets it.
Both take another one, built from all the columns, the table or the constraint name. So
when you export again after adding a foreign key, a name can disappear from the file, but
it does not move to another foreign key. In the rare case where no name is left, `introspect`
writes no file and lists the names that it tried.
[`getSchemaFromDb()`](/guide/schema#names-in-an-introspected-schema) gives the same names.

An exported file says its casing: `export const dbCasing = 'preserve'` when you exported with
`--db-casing preserve`. The commands use it. For a file without this line, `generate ddl` takes
`snake_case` and the other commands take the names as they are. If you exported such a file with
`--db-casing preserve`, add the line, or pass `--casing none` to `generate ddl`.

## Which schema the commands use

The URL given to `--db` names a server, a database and a user, not a schema.
PostgreSQL finds a name written without a schema through the session's
`search_path`. dbsp does not follow it: a command works in the schema its option
names, or in `public`.

With PostgreSQL's default `search_path`, psql and dbsp both work in `public`, and
there is nothing to set. That default is `"$user", public`: if a schema bears the
name of the role, psql uses that schema first, and dbsp still uses `public`.

The two differ when a role has its own `search_path`:

```sql
ALTER ROLE app SET search_path = tenant_a, public;
```

| Run as `app` | Where `employees` is created |
| --- | --- |
| `CREATE TABLE employees (…)` in psql | `tenant_a` |
| `dbsp migrate ./schema.ts --db "$DATABASE_URL"` | `public` |
| `dbsp migrate ./schema.ts --db "$DATABASE_URL" --schema tenant_a` | `tenant_a` |

The option does not have the same name everywhere:

| Command | Option for the database schema |
| --- | --- |
| `migrate`, `inspect`, `release`, `plan`, `apply` without a run id | `--schema <name>` |
| `verify`, `generate ddl`, `introspect` | `--schema-name <name>` |

For `verify` and `generate ddl`, `-s, --schema <path>` is the schema file.
`preflight --reinitialize` has no default: name each schema with `--scope`.
`apply <run-id>` uses the schema of the recorded plan.

## Startup convergence

```bash
dbsp migrate ./schema.ts --db "$DATABASE_URL" --schema "$DBSP_SCHEMA" --format json
```

On PostgreSQL, `dbsp migrate` runs [`migratePg`](./migrate.md) once. The migration guide lists the
changes it admits before sending DDL, including declared adoptions, additions,
eligible columns becoming nullable and managed index maintenance. `dbsp plan` and `dbsp apply`
adopt tables only; they refuse a sequence marked `adopt: true`. It asks for no confirmation and has no dry
run; review a change with `dbsp plan` instead. The schema needs its ledger
first, from `dbsp preflight --reinitialize`. Name each index you manage
yourself with `--external-index <model-table>:<index>`: the table as the model
names it, before `dbCasing` maps it, then the index by its exact PostgreSQL
name; the table part cannot contain `:`. Every result and refusal is a named
outcome with its own exit code, listed by `dbsp migrate --help`; `no-drift` and
`applied` exit 0. A command-line syntax error, such as a missing `--db`, exits 1
like every `dbsp` command.

With a linked SQLite adapter and Node 24.22.3 or later, pass `--db sqlite:<path>`.
The command checks an existing file by default (`--check`). It exits `0` for no
drift, `2` with a plan, or `1` on failure. Use `--apply` to recalculate and apply
the plan against the current database. Apply can create a missing database, and
exits `0` on success or `1` on failure. SQLite uses `main` and the names as written
in the schema. `--format json` includes the outcome and exit code. Use `migrateSqlite`
in application code when a change requires explicit destructive allowances or a
migration callback.

## Other local tools

`dbsp generate ddl` renders SQL for review or caller-owned execution. It is an
explicitly unmanaged API: it does not connect to a database, claim ledger
authority, or apply SQL. `dbsp repl`, `introspect`, and `verify` remain local
exploration and validation tools.

## Interactive SQLite queries

With a built or linked SQLite adapter in your project and Node 24.22.3 or later,
open the project Schema DSL in the terminal. The file selector opens an existing
SQLite database. The dialect selector previews SQL without opening a file.

```sh
dbsp repl --db sqlite:team.db --schema dbsp.schema.ts
dbsp repl --dialect sqlite --schema dbsp.schema.ts
```

Enter NQL to see its SQL. Type `.exec on` in a connected session or start with
`--exec` to run it. A write in NQL also needs a trailing `!`. `.tables`, `.schema`
and `.relations` describe the loaded Schema DSL. Use `.sql` or a leading `!` to
send one native SQLite statement when execution is enabled. Pasted input stays
in the editor until you press Enter. Submit a terminal command on its own. Use `.natural` to
return to NQL from SQL mode. The terminal keeps the column names of an empty
result, prints large SQLite integers with their exact digits, and displays blobs
as SQLite hex literals. The SQLite terminal uses a plain table and shows line breaks
inside a cell as escapes. Native SQL reports completion and displays the rows it
returned. For an NQL program, the inspection views label SQL and parameters from
the compiler's preview.

Use `.quit` or Ctrl-C to leave. While a statement runs, the first Ctrl-C waits
for it and discards queued input. A second Ctrl-C restores the terminal and ends the process. Reopen the
database to check the outcome before retrying a write that had no result.
SQLite applies each supported NQL program using the adapter's own transaction.
Use the native SQLite shell for manual transactions or file import and export.

## Output

Commands that support JSON emit one JSON document to stdout. Human diagnostics
escape control and terminal-control sequences in database-controlled names;
SQL text, credentials, and declarations are not logged by default.

In the PostgreSQL REPL, the JSON report and `db.value.equals` hold a date as an instant, such as
`2026-01-01T23:00:00.000Z` for the day `2026-01-02` read in Paris, and the JSON report writes an
infinite date as `null`. It also writes `null` for a date in a `DateStyle` other than ISO. Cast the
column to text to get the day that PostgreSQL holds. The CSV and table reports write that day.

The reports write a number inside a JSON value or a `numeric[]` with the digits that PostgreSQL sent,
also when JavaScript cannot hold it, unless the value is nested thousands of levels deep.
In `db.value.equals` and the `rows` of `--format json`, such a number can be rounded, or `null` in
`rows` when it is too large. The rest of such a value can change in a report: `NaN`
can be `null`, a key written twice can have one value, and an array can lose its bounds. Cast the
column to text to get exactly what PostgreSQL holds.

When columns of a result have the same name, the CSV and table reports write each of them, in the
order of the query, if the result has rows. The JSON report and the assertions `db.value.equals` and
`db.output` read a value by its name, and get the last one. Give each column its own name with `AS`
to read them all.

`dbsp repl` applies none of the schema's default filters, with or without `--db`. A query that it runs can return rows that `orm.nql` would hide.

On a terminal, a control character in a value, a name or an error of the database has the form
`\u001b`. Tabs and line ends stay, but an interactive table that cuts its lines writes a space for a
line end. SQL shown on a terminal has the same form: do not copy SQL with such a character from there.
The reports of `--input` and the other commands do not change the characters that they write to a file
or a pipe in this way. The interactive session always uses this form, except in the line that you type,
and a narrow table can cut it in two.

## NQL programs that write

In the PostgreSQL REPL, a program is several NQL statements, where each statement but the last ends with `| bind <name>`. When
a statement comes after one that writes, the statements run one after the other, as with `orm.nql`, and each sees what
the earlier ones wrote:

```text
insert into employees set id = 9, name = 'Eve' | select id | bind added
employees | select id, name | order by id!
```

In an `--input` file, end each line but the last with ` \`. The `!` at the end confirms the run; without it, the program
is only shown. When only the last statement writes, and has no bind of its own, the program is sent as one SQL statement
and has no `sequence`. One statement that is an `insert into ... from` or an `upsert into ... from` is refused: use
`orm.nql`.

- **Transaction.** The program runs in one transaction: when a statement fails, nothing that the program wrote stays. After
  `.begin` or `!BEGIN`, it runs in your transaction, and you commit it. The result of a program without your
  transaction is shown after PostgreSQL has confirmed the commit. If the connection is lost during the commit, the error
  is shown, but the commit may have succeeded: look at your data before you run the program again.
- **Result.** The rows shown are those of the last statement. When it is a write that returns no
  columns, a session shows how many rows all the writes changed.
- **SQL.** The reports and the views show each statement of the program, with its bind. The JSON report has them in
  `sequence`; its `sql` and `params`, and the assertions on them, are those of the last statement. A bound read that is
  neither the last statement nor kept from before a write is in the list too, but it is not sent alone: a later
  statement can hold it as a `WITH` clause. The rows of a write, and of a read kept from before a write, are not known before the run, so the SQL shown reads
  them from an empty list, also after the run.
- **Plan.** With `.explain on`, a program that writes and ends with a read is refused, because it has no single plan. On
  PostgreSQL 16 or later, turn explain mode off, enter the program without `!`, and send `EXPLAIN (GENERIC_PLAN)` with
  the SQL of one statement, after `!` or in `.sql` mode. For a statement that reads the rows of a write, this is the plan
  for an empty list.

A program is refused and rolled back when a later statement reads the rows of a write, or of a read kept from before a
write, and these rows have one of the following, even in a column that the statement does not use:

- a `date`, a `timestamp` or a `timestamptz`, when the `DateStyle` of the session is not ISO (NULL and `infinity`
  are accepted); add
  `options=-c%20datestyle%3DISO` to the connection URL, because the session loses a `SET` when its connection closes,
  after an error or a pause of 30 seconds;
- an array that contains NULL, after `SET array_nulls = off`, but only when the statement uses it;
- an array whose elements have no binary form in PostgreSQL, such as `aclitem[]`: leave it out of the bind;
- a bind of more than about 536 million UTF-16 code units once written as JSON, the longest string of Node.js: bind
  fewer columns or rows;
- an array in a bind that is read before a write with both `order by` and a row lock such as `for update`: see below.

Some settings of the session can also change a value of such a bind without an error: a floating-point number when
`extra_float_digits` is 0 or less, a NULL in a domain over an array when `array_nulls` is off, and a `regclass`, an
`interval` or a `money` when the program changes `search_path`, `IntervalStyle` or `lc_monetary`. The default settings
keep every value. See [the rows of a binding](../nql/index.md#typescript-tag-mutations).

### An array in an ordered and locked bind

The last case above needs no special setting. `dbsp repl` ran such a program up to `@dbsp/cli` 9.1.0; it now refuses it,
as `orm.nql` does. Here `skills` is a `text[]`:

```text
employees | where status = 'waiting' | select id, skills | order by id | limit 1 | for update | bind picked
update employees set status = 'assigned' where id in (picked | select id) | select id | bind assigned
picked | select id, skills
```

```text
Invalid NQL binding picked.skills: cannot preserve the result order of a row-locking producer
```

Nothing is written. The program is refused even if its last statement is `picked | select id`. Bind only the key, with
the same order and lock, and read the array from the table afterwards:

```text
employees | where status = 'waiting' | select id | order by id | limit 1 | for update | bind picked
update employees set status = 'assigned' where id in (picked | select id) | select id | bind assigned
employees | where id in (picked | select id) | select id, skills
```

The same row is locked and updated, and its `skills` are shown. The last statement reads the table after the write, so
it shows the new value of a column that the program changes. When several rows are bound, give the last statement its
own `order by`. If you do not need the order or the lock, remove it from the bind instead.

## `.dump` and `.load` do not copy a table

In `dbsp repl`, `.dump` writes the rows of a table to a CSV file, and `.load` inserts the rows of a
CSV file. Use `pg_dump` or `COPY` to copy a table: `.dump` then `.load` can lose, change or refuse

- a date, a `bytea`, an interval, a point or an array;
- a large number inside a JSON value;
- a `NULL`, which comes back as an empty text, or stops `.load` in a column of another type;
- a text that holds an apostrophe;
- a `NULL` or blank row, in a table of one column.

## Published internal adapter export

`@dbsp/adapter-pgsql/internal` is a published subpath used by DBSP's managed
facade. It is unsupported for external integrations; in-process use is trusted
by declaration and the subpath is not a security boundary. Use the public
adapter APIs for supported integrations.
