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
| `dbsp migrate <schema-file>` | Apply startup schema changes on PostgreSQL. |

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
`DROP TABLE` would break it. It also refuses to replace a table whose row-level
security is on in the database and that the schema does not declare with
`enabled: false`, because the new table would have row-level security off.
`apply` does not create comments, row-level security or policies on any table. Its refusal of a change of row-level security says what to do instead, and
[the guide](/guide/rls-policies#_2-create-the-tables) gives the commands.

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
partitions, generated columns or a view. `generate ddl` creates an ordinary
table for each view that the file declares: [the whole list](/guide/schema#names-in-an-introspected-schema).

The file declares [row-level security](/guide/rls-policies) with `withRowSecurity()` for each table that has it, or
that has a policy. It then imports `@dbsp/adapter-pgsql`, so its project must have this package: the command prints a
line that says it. A file with another `dbCasing` than `preserve` imports this package too. A warning names a policy that `generate ddl` refuses, such as one
for a role whose name has a quote. The file does not create the roles, nor what it leaves out: they must exist where you execute the SQL.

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

## Other local tools

`dbsp generate ddl` renders SQL for review or caller-owned execution. It is an
explicitly unmanaged API: it does not connect to a database, claim ledger
authority, or apply SQL. `dbsp repl`, `introspect`, and `verify` remain local
exploration and validation tools.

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

## The connection of a session

On PostgreSQL, a session keeps one connection until it ends, also over a pause. So a `SET ROLE`, any other `SET` and a
temporary table stay. The server can still close the connection: a restart, an administrator, `idle_session_timeout`.

The first statement or command that needs the database after that is refused, and nothing of it runs:

```text
The connection to PostgreSQL was lost, and with it the settings of the session, such as a SET ROLE. Nothing was run. A new connection is open, with the role of --db: set what you need, then enter the statement again.
```

When the connection ends while a statement runs, that statement shows the error, and the next one is refused. In an open
transaction, every statement and `.commit` are refused until `.rollback`, and then the next one is refused in this way.

- **What waits is dropped.** In the terminal, the inputs that you typed during the statement are shown with
  `Not run: the connection was lost before this input.`
- **A batch stops.** With `--eval` or `--input`, the refused statement is reported as failed, the ones after it as not
  run, and the exit code is 1. This is also so when no new connection can be opened; the error is then the one of the
  connection.
- **What was written.** What PostgreSQL confirmed outside a transaction, or with a commit, stays. The writes of a
  transaction that was still open are undone, also those that a batch reports as executed. When the connection is lost
  during a commit, or a write outside a transaction, its error does not say whether it was done: look at your data.
- **`query_timeout` in the connection URL.** After a statement that exceeds it, dbsp asks PostgreSQL for the state of the
  session. Without an answer in the same time, outside a transaction, dbsp closes the connection, and the next statement
  is refused. With an answer, the session goes on with its settings.
- **A pooler** must be in session mode. In transaction mode it can give each transaction another connection of the server,
  which dbsp cannot see: use a direct connection for a `SET`.

`.import` after `.use <schema>` runs the file with `SET search_path TO "<schema>", public` before it. This stays for the
statements that follow, and the message says so. `!RESET search_path` goes back to the one of the connection.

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
  are accepted); add `options=-c%20datestyle%3DISO` to the connection URL, because the session loses a `SET` when its
  connection is lost;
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

## `.dump` and `.load`: a table to a file and back

In `dbsp repl`, `.dump` writes the rows of a table to a CSV file, and `.load` inserts the rows of such a file. The
sections below describe PostgreSQL. [On a SQLite file](#on-a-sqlite-file) says what differs there.

```text
.dump [options] <table> <file>
.load [options] <table> <file>

--delimiter <character>   between two cells; \t is a tab        default ,
--quote <character>       around a cell                         default "
--null-text <text>        the text of NULL                      default: an empty cell
--no-header               the file has no line of names
```

```text
> .dump notes notes.csv
✅ Dumped 4 rows, 2 columns from public.notes to notes.csv
> .load notes_copy notes.csv
✅ Loaded 4 rows into public.notes_copy
```

What you dump with some options, you load with the same options into an empty copy of the table: the declared columns
have the same values. The commands use `exportCsv()` and `importCsv()`, so the
[format of the file](./ddl-helpers.md#what-the-file-holds), the [accepted options](./ddl-helpers.md#the-options) and the
[known limits](./ddl-helpers.md#known-limits) are the ones of these two methods.

- **Options** come before the table. The value of an option is the next word, as it is written; only `\t` has a meaning,
  for the delimiter. A value cannot hold a space or a NUL character, nor start with `--`.
- **The table** is a name that the schema file declares. The file has the declared columns, under their declared names,
  and also the rows that a default filter of the schema hides. Compare the number of columns in the message with the
  one you expect: a column that the schema file does not declare is not in the file.
- **The schema** is the one of `.use` or `--use`, else `public`, whatever the `search_path` of the session. A query
  without `.use` follows the `search_path`, and can read another table. The messages name the schema.
- **The schema file** must be accepted as a whole by the PostgreSQL adapter for the `--casing` in use, as for NQL: a table
  named `user-tags` in it stops both commands for every table.
- **The path** is the rest of the line, with the spaces inside it. A relative one may not leave the working folder
  as it is written (`../f.csv`); an absolute one may be anywhere. `..` is resolved in the text first, then symbolic links
  are followed, also out of the folder, with the rights of the process.

### Load a file of another tool

`.load` guesses nothing. Say how the file is written:

| The file | The command |
|---|---|
| `;` between the cells | `.load --delimiter ; employees f.csv` |
| `;`, and apostrophes around the texts | `.load --delimiter ; --quote ' employees f.csv` |
| no line of names | `.load --no-header employees f.csv`, with all the declared columns, in the order of the schema file |
| an empty cell that means an empty text | `.load --null-text \N employees f.csv`, or another accepted text that the data do not have |
| other names in the header, or a column that the table does not have | correct the file |

With the wrong `--quote`, the quotes of the file can come into a text column without an error, or the file is refused.
To check a file, load it in a transaction in the terminal: `.exec on`, `.begin`, the `.load`, then read some rows that
the file has, and end with `.commit` or `.rollback`. Use `.use` before, so that the query reads the table of the `.load`.

`/dev/stdin` is a source for a batch whose commands come from `--eval` or from another file:

```bash
gunzip -c employees.csv.gz | dbsp repl --db "$DATABASE_URL" --eval '.load employees /dev/stdin'
```

In a terminal, and with `--input /dev/stdin`, the standard input carries the commands.

### When a command fails

A statement that fails outside a transaction leaves the session with its settings, such as the role of a `SET ROLE`. A
rollback also undoes the `SET` that its transaction ran. See [the connection of a session](#the-connection-of-a-session)
for a connection that is lost.

A `.load` that PostgreSQL refuses leaves no row of the file in the table. When it succeeds, the message has the number of
rows that PostgreSQL inserted: a trigger can skip some ([triggers and defaults](./ddl-helpers.md#known-limits)). When
PostgreSQL refuses a row, the message has the place that PostgreSQL gives, such as `COPY employees, line 151`: with a
header, this line is counted after the header, so it is line 152 of the file.

One case is open. Outside a transaction, when the connection is lost after the last row was sent, the message says that
PostgreSQL did not confirm the load: its rows may be in the table. Look at the table before you load the file again.

`.dump` writes to a temporary file, `.dbsp-<id>.tmp`, in the folder of the target, and copies it into the target when the
export is complete:

- An existing target stays the same file, and its content does not change until the copy. The copy is an ordinary write:
  the system can clear the set-user-ID and set-group-ID bits of the file.
- The disk needs room for both files. When the copy fails, the message has the path of the temporary file, which has the
  whole dump; only you can read it. When a temporary file cannot be removed, the message has its path too.
- A target that is not a file (a folder, a pipe, a device), a link to nothing, a file that you may not write, and a folder
  that takes no new file are refused before the table is read.
- `.dump` also refuses a session whose settings write other texts, such as `DateStyle = 'German'`. The message has the
  `SET` to run. See [the settings](./ddl-helpers.md#settings-that-an-export-refuses).

`db.success` in an assertion file is the outcome on the database: `true` when PostgreSQL confirmed the transfer, also if the
file of `.dump` fails after it; `false` when PostgreSQL refused it or the connection failed. It has no value when dbsp or
a file stopped the transfer before PostgreSQL confirmed it; when both fail at the same moment, the file can be the one that is told.

### In a transaction

Both commands run in the open transaction of the session, after `.begin` or `!BEGIN`. The rows of a `.load` stay only if
you commit. After a command that fails, a transaction that was usable stays usable with its earlier writes. When the
connection is lost, or the transaction cannot be restored, only `.rollback` works. A file that `.dump` writes in a
transaction has its uncommitted rows, and stays after `.rollback`.

### Ctrl-C

Ctrl-C in the terminal closes the connection of a transfer at once. The open transaction is never committed.

- `.dump`: the target is as it was, and the temporary file is removed. If it cannot be removed, its path is shown. When the
  copy into the target has begun, it ends as usual before the process does. A second Ctrl-C ends the process at once: it
  can leave an incomplete target and the temporary file, without a message.
- `.load`: look at the table. Without a transaction, PostgreSQL may have inserted the rows just before.

PostgreSQL frees the locks of the session when it notices the end of the connection, which can be after a lock that it
waits for. A source that stays silent, such as a pipe that its producer keeps open, can hold the process until the
producer closes it; so can a named pipe that no producer has opened yet. A process that is killed leaves its temporary file.

### On a SQLite file

With `--db sqlite:<path>`, both commands work in a batch and in the terminal, with the same options, the same file and the
same rules for paths and temporary files. The differences:

- **The table** is the one of `main`, and the messages name it so: `✅ Loaded 4 rows into main.notes_copy`. The
  [values, tables and settings that a transfer refuses](./ddl-helpers.md#transfers-with-sqlite) are the ones of the SQLite
  adapter.
- **The files of the database.** Both commands refuse a path that leads to a file of a database that the session has open,
  attached ones included: the database, its `-wal`, `-shm` and `-journal`, also through a link. They refuse a new file
  with one of these names beside the database too, in any letter case (`MAIN.DB-WAL` beside `main.db`), also where the
  file system tells upper and lower case apart.
- **A refused record.** The message has the record and, when it is known, the column. Records are counted after the header:

  ```text
  ❌ .load failed: UNIQUE constraint failed: notes.id
  importCsv notes, record 2
  Any record number above is counted after the header.
  ```

- **`db.success`** is `false` when SQLite or a record stops the transfer, such as when another connection holds the writer. It
  has no value when dbsp (an option, the header, the kind of table) or a file stopped it before SQLite confirmed it. When
  the export is confirmed and the copy into the target fails, it is `true`.
- **No transaction of the session.** SQLite has no `.begin` here: each `.load` inserts all the rows or none, and commits. To
  check a file, load it into a copy of the database.
- **Ctrl-C** in the terminal closes the session and stops the transfer. When the copy of a `.dump` into its target has
  begun, it ends as usual before the process does; if it fails, the path of the temporary file is shown. A `.load` leaves
  no row of the file, unless its commit had begun: the answer of SQLite is then shown before the process ends. When the
  message says that SQLite did not confirm the load, look at the table.
  A source that stays silent, such as a named pipe that no producer has opened, can hold the process until it answers.
- **One line.** In the SQLite terminal, a `.dump` or a `.load` stands on one line; a batch file can continue it with `\`.

## Published internal adapter export

`@dbsp/adapter-pgsql/internal` is a published subpath used by DBSP's managed
facade. It is unsupported for external integrations; in-process use is trusted
by declaration and the subpath is not a security boundary. Use the public
adapter APIs for supported integrations.
