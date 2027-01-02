---
title: Mutations
---

# Mutations

`@dbsp/core` provides four mutation builders — insert, update, delete, and upsert. All require an explicit `.execute()` call; none run implicitly. Every builder also supports `.dump()` for SQL inspection without hitting the database.

---

## Insert

`values()` checks column keys and value types, but it cannot yet derive which
columns are database-generated or have defaults. Required-column enforcement
therefore remains with the database; an empty row is rejected before SQL is
compiled.

```typescript
// Insert a single row
orm.insert('users')
  .values({ name: 'Alice', email: 'alice@example.com' })
  .dump();
```

### Bulk Insert

Pass an array to `.values()` to insert multiple rows. On PostgreSQL, this uses a single statement. Missing enumerable own keys use the column DEFAULT in that row. Explicit `undefined` or `null` uses SQL NULL on the VALUES path. Heterogeneous inserts and large batches whose cells a column array cannot carry use VALUES (see [Large batches](#large-batches)). PostgreSQL limits heterogeneous inserts to 131,070 cells (rows × union columns, twice its bind limit). Split larger PostgreSQL batches by shape.

SQLite uses one statement when every row specifies the same fields. With different field lists, SQLite runs ordered statements atomically, and omitted fields use their live defaults.

```typescript
orm.insert('users')
  .values([
    { name: 'Alice', email: 'alice@example.com' },
    { name: 'Bob',   email: 'bob@example.com'   },
  ])
  .dump();
```

### RETURNING

Use `.returning()` to get back specific columns from the inserted rows:

```typescript
const { sql: newUserSql } = orm.insert('users')
  .values({ name: 'Alice', email: 'alice@example.com' })
  .returning(['id', 'name', 'createdAt'])
  .dump();

```

Plain multi-row `returning(columns)` on a single statement promises no order. With `returning(columns)`, a SQLite mixed-field insert yields its rows in input order.

#### Match returned rows to inputs

Use `returning(columns, { matchInput: true })` with `values()` to
pair generated keys and other returned values with the rows you supplied.

The array the first `afterMutation` hook receives, or `execute()` returns when no hook transforms it, has exactly as many entries as rows inserted from, in their order: the rows as written after the `beforeMutation` hooks.
Only the pairing is guaranteed. Keys can have gaps and can decrease between
input positions. An upsert with `doNothing()` returns `null` for each input that
inserted no row, whether a conflict or a trigger suppressed it. A plain insert
fails, and writes nothing, when an input has no inserted row. The hooks receive
`affectedRows` as the number of written rows. The option requires an explicit,
nonempty returning column list without `*`, and refuses `from()` and
`affectedRows()`. Each database pairs the rows in its own way.

##### SQLite

The adapter writes each input with its own `INSERT`, in the order of the inputs and as one unit. It needs no generated
key, and the rows can set the key. The rows of an `insert()` can name different columns. Those of an `upsert()` name the
same ones.

- `doNothing()`: if two inputs conflict with each other, the first one that is written keeps the key, and the other gives
  `null`.
- `doUpdate()` is accepted, with the limits of any `doUpdate()` of several rows: two inputs with the same conflict key are
  refused before the first write. An input whose update condition is false gives `null`.
- With an immediate foreign key between two inputs, put the parent first.
- A failed write is undone, and the transaction around it stays usable, unless a trigger or a conflict rule of the table
  ends that transaction. Under `journal_mode = off`, in any database of the connection, SQLite cannot undo a write, so the
  option is refused.

##### PostgreSQL

If two inputs conflict with each other, PostgreSQL chooses the winner.

The statement reserves a key from the target's sequence for each input ordinal
in a CTE. PostgreSQL evaluates the shared volatile CTE once and the
data-modifying CTE to completion. The statement joins the
`RETURNING` rows to the reservations by key, and the adapter places each row
at its input ordinal. The adapter sends the statement unprepared. PostgreSQL
resolves the INSERT target at parse time and binds the same table as a `regclass`
before executing the statement. A trigger can change `search_path` during
execution and the sequence lookup still uses the bound table. Coordinate any
concurrent DDL that could change name resolution between parse and bind or
change the sequence's ownership.

The correspondence checks raise the first applicable error in this order.
Errors from other parts of the statement, such as a primary-key violation,
can occur before the checks complete.

1. A returned key matches no input row.
2. A returned key repeats.
3. A reserved key repeats.
4. On a plain insert, an input has no inserted row.

A failed check undoes the statement's writes. Sequence values already consumed
are spent. Inside `orm.transaction()`, a failed match aborts the transaction
scope it ran in. The adapter refuses the next call through that scope with
`PgTransactionAbortedError`, whose cause is the match error. An `onError` hook
may replace the error the caller sees. dbsp rolls back a SQL transaction it
opened. If dbsp opened the scope at a savepoint inside an existing transaction,
it restores that savepoint and the outer transaction may continue. Calling
`orm.transaction()` on a borrowed client requires `managedTransactions: true`.
A standalone mutation on a borrowed client in an open transaction uses a
statement savepoint, so the surrounding transaction stays usable after a failed
check.
Errors in driver parsing, adapter decoding, read-type conversion or an
`afterMutation` hook can occur after PostgreSQL has carried out the write.
In autocommit a successful statement remains committed.

The guarantee requires BEFORE INSERT triggers to leave reserved keys intact
and rules to leave the INSERT intact. A permutation of reserved keys can look
valid to the checks. The same applies on `doNothing()` if one row takes
another input's reserved key and that other input is suppressed. A changed
key on a skipped row leaves `null` at that position. The result is the INSERT's
`RETURNING` image. Updates performed by AFTER INSERT triggers are outside it.

Use a single-column primary key with `autoIncrement: true` or `identity` set
in a model that describes the target's identity modes. The target must own
the sequence. A partition whose identity is inherited raises a
missing-sequence error. Insert through the partitioned parent in that case.
Without an owned sequence on an eligible target, use the ordinary returning
form.
A serial column's default must return its owned sequence's value directly.
If the model still marks the column as generated after its default changes,
matching can reserve from the owned sequence and raise a primary-key violation
if the key is already present. If the replacement default points to a different
sequence, a freshly introspected model loses the generation marker and matching
refuses the key before SQL.

The role needs INSERT on the target columns, including the key, SELECT on
the key, projected and conflict-target columns, and USAGE or UPDATE on the
sequence plus USAGE on its schema. In particular, reserving identity values
requires explicit sequence privileges.

Every row must name the same columns and omit the generated key. Use
`null` for an explicitly empty cell. The option refuses
`doUpdate()`, and a conflict target that is empty or names the key. An
`ALWAYS` identity key requires an override, so rows that also set another
`ALWAYS` identity column are refused. The compiled statement of the adapter must
answer `matchInput`, and the adapter must implement `executeWithMeta()` to execute it.
Compiled matching queries use `execute()` or `executeWithMeta()`. Use the
builder to recompile a matching mutation. The SDK rejects rebuilding it with
`rebuildCompiledQuery()`.

Input values travel in column arrays. Use scalar cells or `param(v)`. Other
expressions, array-typed columns, unqualified and `pg_catalog`-qualified
`box`, `geometry` and `geography` in any schema, and arrays outside JSON columns
are refused. PostgreSQL interprets other declared types.
Matching binary cells require a declaration of `pg_catalog.bytea` or a native
`bytea` type identified by introspection. Matching carries the raw spans of
native `Buffer`, typed-array and `DataView` values, including views from another
JavaScript context. Use `param(view)` when the TypeScript column type represents
`bytea` as text. Keep the underlying storage and bytes stable until the driver
serializes the parameter. JSON cells accept plain JSON values or JSON text. A JavaScript
`null` or `undefined` is
SQL NULL, while the string `'null'` is JSON null. Accessors, custom serializers,
and non-finite JSON numbers are refused. Matching uses Node's type predicates
to refuse detectable native objects such as a Map, a boxed number, or a crypto
key even when their prototype was changed.
Matching treats plain JSON documents
that resemble expressions as data. Matching validates expression marks on a
`param()` wrapper before unwrapping it once. It then validates marks on the
value and its nested data. A competing mark or marker accessor on the wrapper
causes a refusal before SQL.

A non-JSON scalar column can carry a plain record using ordinary scalar
serialization. Nested plain records and dense arrays can come from another
JavaScript context. Nested local Dates become ISO strings, and array elements
set to `undefined` or `NaN` become JSON null. Matching refuses foreign Dates
before SQL, both as whole scalar cells and inside scalar records. A whole local
Date is bound using its native time value. Unrelated application properties on
these dates are left unread. The whole cell is SQL NULL when its value is
`null` or `undefined`.

The final `returning()` mode determines how insert and upsert handle ambiguous
values. Ordinary mode classifies Proxy-backed values, custom accessors and
callable properties named `buildIntent` or `buildSubqueryIntent` at compilation,
before hooks and SQL. On Node, matching refuses Proxies without invoking their
traps. It also refuses inherited JSON accessors involved in structural
classification. A known invalid builder still fails at
`values()`. If a matching `beforeMutation` hook supplies an invalid builder
as a cell, continuing from `onHookError` retains the last accepted rows.

`maxBatchSize`, when given as a compile option, rejects larger batches.
Each payload array and each array of positions is subject to PostgreSQL's 1 GB
field limit.
Qualify an explicit type as `pg_catalog.text` to select the built-in type
regardless of the connection's `search_path`.
Matching mutations also keep the catalog identity of built-ins when you use
the model returned by adapter introspection. Loading a fresh model recovers
that identity for earlier models. Key eligibility still follows the model's
generation marker.

A logical `json` column without a physical override travels as PostgreSQL
`json` in a matching write. A target `json` column preserves the original JSON
text, and a target `jsonb` column applies its normal assignment conversion.
An explicit `dbType` still governs the choice. Without catalog provenance, an
unqualified authored name follows PostgreSQL's type resolution, subject to the
transport conversions above. Qualify `pg_catalog.json` or `pg_catalog.jsonb`
for the native type, and include the type schema for a custom type with either
name. Schema generation continues to use `jsonb` by default for the logical
shorthand. Set `dbType: 'pg_catalog.json'` to generate a physical `json` column.

Custom driver parsers do not affect the correspondence: dbsp reads its private
positions itself. They still apply to the columns you asked for.

A matching batch containing SQL NULL requires `array_nulls=on` on its
connection. With `array_nulls=off`, the statement rejects the entire batch.
`dump()` compiles the builder's rows without running hooks. Execution uses
the cells accepted after `beforeMutation`. PostgreSQL
binds present values in typed column arrays before triggers run, and the
statement restores SQL NULLs from the bound input positions. PostgreSQL can
reject an invalid value during parameter binding before the setting check.
Matching leaves the session setting as configured. Text `'NULL'` and JSON text
`'null'` by themselves work with either setting.

An ordinary column-array insert refuses the statement when PostgreSQL reads a
top-level `null` or `undefined` in a one-dimensional column array that was
decoded as a non-NULL value under `array_nulls=off`. A `null` nested inside an array cell
is outside this check. For array-eligible rows at the default threshold, 50
rows use scalar `VALUES` and can store SQL NULL under `off`. With 51 rows,
the column-array strategy refuses the same batch.

### JSON text in ordinary column-array writes

`batchSet()`, column-array inserts and column-array upserts with `DO NOTHING`
preserve the supplied JSON text, including whitespace and duplicate keys, when
the model declares `json` without a physical override and the destination is a
PostgreSQL `json` column. A physical `jsonb` column still validates at Bind
and stores the binary datum directly. Expressions that read the `batchSet()` source, such as
`jsonb_typeof(t.doc)`, still read a JSONB value. PostgreSQL `json` can store
escaped `\u0000` when the write uses no expression that requires a JSONB
conversion. An NQL program that binds and rematerializes the returned document
as `jsonb` can still fail with `22P05` and roll back. Bind only the ID if the
next statement needs no document.

Text-dependent expression indexes, constraints and triggers see the exact
document. A text-based conflict can now insert a distinct document with
`DO NOTHING`, and a check requiring normalized text can reject it with `23514`.
Inferred arrays support physical `json`, `jsonb`, and `text`. An unsupported
application scalar can reject the input at Bind, for example with enum
`22P02`, or fail with `22023` at assignment. An implicit array mismatch can
fail with `42804` at Parse. Declare the actual array type and use its supported
VALUES or SET path. Declare `dbType: 'pg_catalog.jsonb'` to keep the previous
JSONB transport and assignment cast. A custom type named `jsonb` can shadow
the native type and cause `42846` in the update projection or `22023` at
assignment. Declare a schema-qualified `dbType` to select the desired type.

Generated values in mixed batches to native `json` retain JSONB normalization.
Near PostgreSQL's JSONB size limit of about 256 MiB, the binary record envelope
can cause `54000` and abort a batch that the previous transport accepted.
Write the generated value in a separate batch with `dbType: 'pg_catalog.jsonb'`
to keep the previous transport and leave the authored strings in the inferred
batch. PostgreSQL can also exhaust its per-value rendering limit near 1 GiB.
For physical `text`, the textual envelope can also hit the per-value limit
before the direct assignment would. Use explicit `dbType: 'pg_catalog.jsonb'`
for such a value.

For generated JSON and normalized text, PostgreSQL populates a record to
produce the assignment value. A domain on another field can check a synthesized
NULL, which may raise `23502`, `23514`, or `42501` for a check function.
Domain functions can also have their usual side effects. An explicit
`dbType: 'pg_catalog.json'` preserves authored JSON or
`dbType: 'pg_catalog.jsonb'` retains the historical normalization without
record population. The SQL performs no direct catalogue read.

Qualify the table's schema if a same-named type takes precedence over its row
type, including for a table named `text`. These inferred arrays use unnamed
statements so PostgreSQL resolves the destination on every parse. When you run
SQL exported by `dump()` yourself, reparse it if the destination can resolve
to a different type, for example after a `search_path` change. Each column
has a single bound array. PostgreSQL limits the total Bind message to about
1 GiB, including array and protocol overhead. Split oversized writes into
smaller batches. A result projection or expression that renders JSONB is
subject to PostgreSQL's rendered-value size limit.

---

## Values

The values of `set()`, `values()`, `doUpdate()` and `batchSet().set()` follow one rule:

| Value | Becomes |
|-------|---------|
| string, number, boolean, `bigint`, `Date`, array, plain object | a bound parameter `$N`; an array in a json column is bound as its JSON text (see [JSON arrays](#json-arrays)); `null` and `undefined` keep their handling |
| `param(v)` | a bound parameter carrying `v`, as given; an array `v` assigned to a json column is bound as its JSON text |
| an expression: `op()`, `fn()`, a finished `caseWhen()`, `literal()`, `exprRef()`, a subquery, a table `ColumnRef`, a schema `ref()` | compiled SQL |
| `sql('…')` | the parsed raw fragment |
| a query builder (`orm.select(...)`, `subquery('t').select('col')`) | a scalar subquery that keeps the builder's filter policy, as in [Subqueries](./subqueries#scalar-subqueries-used-as-expressions); any other builder (a set operation, `withCte()`, `orm.recursive()`, `orm.nql`, a mutation builder) is refused |

In `set()`, `doUpdate()` and `batchSet().set()`, an expression reads the target row:

```typescript
import { caseWhen, eq, exprRef, fn, gt, literal, op, sql } from '@dbsp/core';

// UPDATE products SET price = products.price * 1.1 WHERE products.sku = $1
orm.update('products')
  .set({ price: op('*', exprRef('price'), 1.1) })
  .where(eq('sku', 'A-1'))
  .dump();

// INSERT INTO products (sku, price, active) VALUES ($1, $2, $3) ON CONFLICT (sku) DO UPDATE
//   SET price = excluded.price, active = CASE WHEN products.price > $4 THEN false ELSE true END
orm.upsert('products')
  .values({ sku: 'A-1', price: 10, active: true })
  .onConflict(['sku'])
  .doUpdate({
    price: sql('excluded.price'),
    active: caseWhen(gt('price', 100), literal(false)).else(literal(true)),
  })
  .dump();

// INSERT INTO posts (title, published, "createdAt") VALUES ($1, $2, now())
orm.insert('posts')
  .values({ title: 'Hello', published: false, createdAt: fn('now') })
  .dump();

// UPDATE products SET active = t.active,price = products.price * 1.1
//   FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS sku, pg_catalog.unnest(CAST($2 AS bool[])) AS active) AS t
//   WHERE products.sku = t.sku
orm.update('products')
  .batchSet('sku', [{ sku: 'A-1', active: true }, { sku: 'B-2', active: false }])
  .set({ price: op('*', exprRef('price'), 1.1) })
  .dump();
```

A `values()` row has no column to read: a column reference there (`exprRef('title')`, a `ColumnRef`, a
column inside `op()` or a `caseWhen()` condition, an `outerRef()` reaching the inserted row) throws
`InvalidOperationError` (`values() cannot read column 'title'; …`). A subquery that reads only its own tables is
accepted. The text of a `sql()` marker is not analysed.

`excluded` (the row proposed by an upsert) is not visible to expressions: write `sql('excluded.price')`, or call
`doUpdate()` without arguments to set every non-conflict column from it.

In a string constant of a `sql()` fragment, a backslash is an ordinary character: `sql("concat('C:\\temp', '')")`
stores `C:\temp` whether PostgreSQL's `standard_conforming_strings` is on or off.

Plain objects in assignments bind whole, including `{ kind: 'param', value }`
and `{ kind: 'ref', column, outer: true }`. Use `param(value)` to specify a
parameter or `outerRef(column)` to refer to an enclosing query. Only a
library-issued expression or builder receives SQL meaning. This rule
also applies to explicit conflict SET assignments when the insert uses
`.from(batch)`. Match keys and `batchValues()` write sources have separate
carrier checks.

For an ordinary PostgreSQL JSON assignment, `values()`, `set()` and
`doUpdate()` refuse `Set`, `Map`, `WeakSet` and `WeakMap` values when the
compiler can inspect them without triggering a Proxy trap and finds no
serializer. The check covers native JSON columns, columns declared with logical
type `json` or `jsonb` over a custom domain, and values inside an explicit
`param()`, including collections from another JavaScript realm. It also checks
direct batch assignments to JSON domains. Ordinary documents, class instances with enumerable own
fields, and values with `toJSON` or `toPostgres` keep their usual encoding.
Pass `[...value]` for a `Set`, `Object.fromEntries(value)` or `[...value]`
for a `Map`, and the original JSON data for a weak collection. The compiler
names the column before submitting the statement, including when a `BEFORE`
trigger would rewrite the value or `ON CONFLICT DO NOTHING` would skip the row.

### JSON arrays

A JavaScript array written to a json column is bound as the text `JSON.stringify(value)` returns, bare or in
`param()`, in `values()`, `set()`, `doUpdate()`, batch inserts and upserts, `batchSet().set()` and NQL tag mutations;
a `batchSet()` row cell takes a bare array only (a `param()` cell is refused, as every expression cell is). A json column here is one whose logical type is `json` or `jsonb` and whose
declared type is the catalog type: no `dbType`, or `json`/`jsonb`, optionally in `pg_catalog`. Unquoted names ignore
case. Quoted names must match the catalog spelling exactly. So
`[]` is stored as `[]` and `[1, 2]` as `[1, 2]`. In ordinary mutations, `undefined`, `NaN` and `Infinity` elements become
`null` and a `Date` its ISO string, as `JSON.stringify` does; an NQL interpolation keeps NQL's parameter checks, which
refuse `undefined` and non-finite numbers at the top level and inside nested arrays. A string is bound as given (jsonb
stores its normal form), so a serialiser of your own keeps working. A builder array that JSON cannot serialise (a
`BigInt` element, a cycle) is refused by name before any SQL runs.

A direct assignment to a column declared with a custom scalar type uses the parameter type PostgreSQL
resolves for that execution. A domain over `json` or `jsonb` accepts a JavaScript array with the same JSON
encoding as a native JSON column. When an array contains a `toJSON` callback, domain encoding traverses the
source document at execution so the callback can update its receiver or later elements. A domain over a
PostgreSQL array uses native binding and rejects an evaluated
assignment when `array_nulls=off` changes a SQL NULL cell into text. A declared PostgreSQL array, including an
array of domains, keeps its native binding. The adapter rejects a candidate JavaScript array with a `toPostgres`
serializer because the driver would ignore it. An array inside an expression such as `cast(param([1]), 'int4[]')`
uses the expression's binding rules. Qualify an application domain whose name coincides with a PostgreSQL
catalog type, for example `dbType: 'app.text'`.

For direct custom-type array assignments, `.dump()` indicates that the adapter resolves the type when
executing the compiled mutation. The catalog lookup stays on the execution connection. If you run only
the exported SQL, pass explicit JSON text for a JSON domain array. Use explicit JSON text for these arrays
in `batchSet()` row cells and `returning(columns, { matchInput: true })` as well.

### Large batches

Above `batchThreshold` (default 50 rows), an INSERT or UPSERT binds each column as one array and expands it with
`unnest`. A batch that has a cell such an array cannot carry as one element (an expression, a `sql()` marker, an
array, an object other than a plain object, `Date` or binary value, or a plain object holding a function or an
accessor), a binary value in a column that is not `bytea`, or a column declared with an array type or with `box`,
`geometry` or `geography` (types whose array form an `unnest` column cannot carry) takes
VALUES instead, so it stores the same rows. This holds above the threshold and with `batchThreshold: 0`. Such a batch compiles every cell in place, so it uses one parameter per
bound value (an expression may emit none, one or several), and it is refused above 65,535 parameters: split the rows.
As the final statement of an NQL program, the count includes the parameters of the program's bindings.

---

## Update

```typescript
const userId = 1;

import { eq } from '@dbsp/core';

orm.update('users')
  .set({ name: 'Alice Smith' })
  .where(eq('id', userId))
  .dump();
```

Ordinary scalar `update()` **requires a `.where()` clause**; `batchSet()` uses its required match keys. Omitting `.where()` from an ordinary update throws `UnsafeOperationError` — this is a safety guard against accidental full-table updates.

Successive `.where()` calls on `update()`, `modify()` and `delete()` combine with AND, as on `select()`: `.where(any('id', ids)).where(isNull('checkedAt'))` updates only the listed rows whose `checkedAt` is null.

### Batch Update

`batchSet(matchKeys, rows)` requires identical enumerable own keys and every match key in every row; a mismatch refuses with the zero-based row index and key. Scalar `.set()` assignments apply to every row, including evaluated `sql` raw expressions.

Each row column travels to PostgreSQL as one array, so a row cell must be a plain value that array carries as `set()` would store it. These cells are refused by name, with the row index and column, before any SQL runs:

- an expression, `param()`, `sql()`, a column reference or a query builder: batch cells are plain values, use `set()` per row (complete an unfinished `caseWhen()` with `.else(value)` first);
- `outerRef()`: a batch row has no enclosing query, so pass the value;
- a JavaScript array in a match column (a JavaScript array is not a match key; match on a scalar column), or in an assignment column that is not a json column (pass a value the column type accepts); in a json assignment column it is bound as its JSON text (see [JSON arrays](#json-arrays));
- plain `param`- or `outerRef`-shaped documents used as match keys. These shapes are data in assignment cells and follow the assignment carrier's normal requirements;
- a class instance, or an object with an accessor or a function property: pass a string. For a plain assignment document with `kind: 'param'`, fluent `batchSet()` omits a non-enumerable `value` getter without calling it;
- a binary value (`Buffer`, `Uint8Array`, …) in a column that is not `bytea`;
- `null` or `undefined` in a match column: a `NULL` key matches no row, so update that row with `where()` and `set()`.

If PostgreSQL decodes a top-level `null` or `undefined` row cell in a
one-dimensional column array as a non-NULL value under `array_nulls=off`, the update
fails when it reads the batch. After successful array decoding, a filter that
PostgreSQL proves false before reading the batch, such as `inArray('id', [])`,
skips the check and affects zero rows. An element type such as `integer` can
reject bare `NULL` during decoding even with that filter. A scalar
`.set({ column: null })` assignment writes the SQL literal `NULL` outside the
arrays. The check does not inspect a `null` nested inside an array cell.

Two rows with the same match key (equal strings, numbers, booleans, bigints, dates or binary values) are refused too: PostgreSQL would update that row from one of them in no defined order. Merge them, or split the batch.

That comparison reads the keys as given, before any SQL. Keys that differ as JavaScript values but are equal for the column are not seen, and PostgreSQL then picks one of the two rows: `'1.0'` and `'1'` in a `numeric` column, two spellings of one timestamp, `'[1]'` and `'[ 1 ]'` in a `jsonb` column, `'a'` and `'A'` under a case-insensitive collation, a number `1` beside a string `'1'`.

#### Duplicate match check

When a batch can carry such keys, ask PostgreSQL to check them:

```typescript
orm.update('users')
  .batchSet(
    'id',
    [
      { id: 1, name: 'Alice Smith' },
      { id: 2, name: 'Bob Jones' },
    ],
    { duplicateMatchCheck: true },
  )
  .dump();
```

The statement then fails, changing no row, when a row it updates was matched by a batch row whose key equals another batch row's key for the match columns, compared after the column's cast and under its collation. The error is PostgreSQL's, with SQLSTATE `22P02` (also the code of invalid input in a cell) and a message that contains `"batchSet on <table>: <n> updated rows match more than one batch row"`; no bound value appears in it. Repeated keys that update no row (no row has that key, or `where()` excludes it) are accepted, and the comparison of keys as given is skipped: `.dump()` does not refuse them.

The option changes the statement: the UPDATE runs inside a `WITH` whose outer `SELECT` holds the check, so `executeWithMeta()` reports the command `SELECT`. Returned rows, their conversion and the affected-row count are those of the plain statement. Measured on PostgreSQL 18.6 (medians of 7 runs, the plain statement = 1.00):

| Batch | Plain | With the check |
|---|---|---|
| 1,000 keys, 1,000 rows, indexed match column | 11.4 ms | 14.7 ms (×1.29) |
| 50,000 keys, 50,000 rows, indexed | 374.4 ms | 533.0 ms (×1.42) |
| 1,000 keys, 1,000,000 rows, indexed | 21.1 ms | 20.7 ms (×0.98) |
| 50,000 keys, 200,000 rows, not indexed | 478.1 ms | 543.6 ms (×1.14) |

Bounds:

- The check is exact when the `=` PostgreSQL resolves between the column and the cast batch key is an equivalence. The geometric types compare with a tolerance (`circle` by area): with them a batch can be refused although one batch row matched, or accepted although two did.
- The cost table holds for keys PostgreSQL can hash or sort to join the updated rows with the batch. Under a nondeterministic collation, or with a type that has neither a hash nor a btree operator class, that join is a nested loop: its cost grows with the number of updated rows times the number of batch rows.
- The batch key is cast to the type the model declares for the column (`dbType`, normalised: `varchar(25)` travels as `text[]`). When that is not the column's physical type, batch keys are compared under the cast's type.
- A target whose rewrite rules forbid a data-modifying `WITH` or `UPDATE … RETURNING` (a `DO ALSO` rule, a conditional or multi-statement `DO INSTEAD` rule) cannot take the option: PostgreSQL refuses the statement with `0A000`.
- An adapter that writes the check adds `duplicateMatchCheck` to `answers` of the compiled query; without it, the builders refuse the option before the statement runs. Code calling `adapter.compileBatchUpdate()` directly reads `answers` itself.

A row or match column of type `box`, `geometry` or `geography` is refused (its array form cannot travel in a column array); a column that appears only in `.set()` keeps its scalar assignment.

### Update All Rows (Intentional Full-Table)

When you genuinely need to update every row, use `updateAll()`:

```typescript
orm.updateAll('users')
  .set({ active: false })
  .dump();
```

### Update with RETURNING

```typescript
import { eq } from '@dbsp/core';

const { sql: updatedSql } = orm.update('users')
  .set({ active: true })
  .where(eq('email', 'alice@example.com'))
  .returning(['id', 'name', 'active'])
  .dump();
```

---

## Delete

```typescript
import { eq } from '@dbsp/core';

orm.delete('posts')
  .where(eq('published', false))
  .dump();
```

Like ordinary scalar `update()`, `delete()` **requires a `.where()` clause**. Use `deleteAll()` when you intend to remove every row:

```typescript
orm.deleteAll('users').dump();
```

### Delete with RETURNING

```typescript
import { eq } from '@dbsp/core';

const { sql: removedSql } = orm.delete('posts')
  .where(eq('published', false))
  .returning(['id', 'title'])
  .dump();
```

### Relation guards with exists()

Mutation `WHERE` clauses can use relation-aware `exists()` guards. The relation must be declared in the schema; the compiler emits the foreign-key correlation and your extra relation filter. `.dump()` compiles the mutation without opening a database connection.

```typescript
const __mutationGuardDb = schema({
  posts: {
    id: { type: 'integer', primaryKey: true },
    title: 'string',
    archived: 'boolean',
  },
  comments: {
    id: { type: 'integer', primaryKey: true },
		postId: ref('posts', { as: 'post', inverse: 'comments' }),
    flagged: 'boolean',
  },
} as const);

const __mutationGuardOrm = createOrm({
  schema: __mutationGuardDb,
  adapter: createPgCompileOnlyAdapter({ model: __mutationGuardDb.model }),
});

const __mutationGuardDump = __mutationGuardOrm.update('posts')
  .set({ archived: true })
  .where(exists('comments', { where: eq('flagged', true) }))
  .dump();

if (
  !__mutationGuardDump.sql.includes('WHERE EXISTS') ||
  !__mutationGuardDump.sql.includes('comments_exists_0.flagged = $2') ||
  __mutationGuardDump.params.length !== 2 ||
  __mutationGuardDump.params[0] !== true ||
  __mutationGuardDump.params[1] !== true
) {
  throw new Error('mutation exists() relation guard did not compile as expected');
}
```

---

## Upsert

Insert a row, or update it on conflict. Batch upsert rows must have identical enumerable own keys (key order may differ). Explicit `undefined` or `null` uses SQL NULL on the VALUES path. A column-array upsert refuses the statement when PostgreSQL reads a top-level `null` or `undefined` in a one-dimensional column array that was decoded as a non-NULL value under `array_nulls=off`. The check does not inspect a `null` nested inside an array cell.

`doUpdate({})` is refused: name a column to update, or use `doNothing()`. A `doUpdate()` without arguments updates the inserted columns (with a column target, those that are not conflict columns); when that leaves none, the upsert is refused rather than compiled with an empty `DO UPDATE SET`. `doUpdate()` also needs a conflict target: `onConflict([])` with `doUpdate()` is refused, while `onConflict([])` with `doNothing()` compiles `ON CONFLICT DO NOTHING`.

```typescript
// Auto-update all non-conflict columns
orm.upsert('users')
  .values({ name: 'Alice', email: 'alice@example.com', active: true })
  .onConflict(['email'])
  .doUpdate()
  .dump();

// Insert the values() row unchanged; apply only the specified doUpdate() values on conflict.
orm.upsert('users')
  .values({ name: 'Alice', email: 'alice@example.com', active: true })
  .onConflict(['email'])
  .doUpdate({ name: 'Alice Updated', active: true })
  .dump();

// Skip the row silently on conflict
orm.upsert('users')
  .values({ name: 'Alice', email: 'alice@example.com' })
  .onConflict(['email'])
  .doNothing()
  .dump();

// Conflict by columns
orm.upsert('users')
  .values({ name: 'Alice', email: 'alice@example.com' })
  .onConflict(['email'])
  .doNothing()
  .dump();

// With RETURNING
const { sql: resultSql } = orm.upsert('users')
  .values({ name: 'Alice', email: 'alice@example.com' })
  .onConflict(['email'])
  .doUpdate()
  .returning(['id', 'name'])
  .dump();
```

### Advanced ON CONFLICT patterns

The basic upsert patterns above cover most use cases. The following patterns handle edge cases you will encounter in production schemas.

#### Selecting a specific constraint

When a table has multiple unique constraints, specify which one governs conflict detection. Use `.onConflictConstraint(name)` to target a constraint declared on the target table instead of listing columns. The declared constraint is resolved to its physical database name; any other name is rejected rather than passed through as a catalog constraint, except the names that dbsp computes. For the primary key, use the [name that the schema declares](/guide/schema#primary-key-its-order-its-name-or-none). `pk_<table>`, with the name of the table in the schema, is also accepted when no constraint is declared under that name and no other constraint of the table has the computed name: it stands for the name that dbsp computes for the key of that table, and the database must have a constraint with the computed name. In the same way, `<table>_<column>_key` stands for the UNIQUE constraint of a column with `unique: true`, unless a constraint is declared under that name, which is then the target, or another constraint of the table has the computed name. PostgreSQL refuses the statement when the table has no constraint of that name.

```typescript
// doctest: skip — constraint names are DB-specific
orm.upsert('users')
  .values({ name: 'Alice', email: 'alice@example.com', externalId: 'ext-001' })
  .onConflictConstraint('users_email_unique')
  .doUpdate({ name: 'Alice Updated' })
  .dump();
// SQL: INSERT INTO "users" (...) VALUES ($1, $2, $3)
// ON CONFLICT ON CONSTRAINT "users_email_unique"
// DO UPDATE SET "name" = $4
```

Source: `onConflictConstraint(constraintName: string)` in `packages/core/src/dx/mutation-builders.ts`.

#### Partial-index conflict targets with a WHERE clause

PostgreSQL partial indexes restrict conflict detection to rows that satisfy a condition. The fluent `.onConflict()` API accepts only a column array and cannot express the partial-index predicate, so do not use it to target a partial unique index. Use a non-partial unique constraint with the fluent builder, or an explicit SQL escape hatch when you must target a partial index.

```typescript
// A non-partial unique index: CREATE UNIQUE INDEX ON "products" ("sku")
orm.upsert('products')
  .values({ sku: 'ABC', price: 99.99, active: true })
  .onConflict(['sku'])
  .doUpdate({ price: 99.99 })
  .dump();
// SQL: INSERT INTO "products" ("sku", "price", "active") VALUES ($1, $2, $3)
// ON CONFLICT ("sku")
// DO UPDATE SET "price" = $4
```

> **Note:** The `WHERE` passed as the second argument to `.doUpdate()` applies to the UPDATE action, not to conflict-target inference.

#### Conditional DO UPDATE predicates

Use the second argument to `.doUpdate(set, where)` when conflict detection should happen normally, but the conflicting row should only be updated if the existing target row matches a predicate:

```typescript
import { eq } from '@dbsp/core';

orm.upsert('products')
  .values({ sku: 'ABC', price: 99.99, active: true })
  .onConflict(['sku'])
  .doUpdate({ price: 99.99 }, eq('active', true))
  .dump();
// SQL: INSERT INTO "products" ("sku", "price", "active") VALUES ($1, $2, $3)
// ON CONFLICT ("sku") DO UPDATE SET "price" = $4
// WHERE "products"."active" = $5
```

This `WHERE` belongs to the `DO UPDATE` action. If it evaluates to false, PostgreSQL leaves the existing conflicting row unchanged.

#### Multi-column conflict targets

List all columns that compose the unique constraint when the conflict target spans multiple columns:

```typescript
orm.upsert('userRoles')
  .values({ userId: 1, roleId: 3, grantedAt: new Date() })
  .onConflict(['userId', 'roleId'])
  .doUpdate({ grantedAt: new Date() })
  .dump();
// SQL: INSERT INTO "userRoles" (...) VALUES ($1, $2, $3)
// ON CONFLICT ("userId", "roleId")
// DO UPDATE SET "grantedAt" = $4
```

#### DO NOTHING vs DO UPDATE — when to use each

| Need | Use |
|------|-----|
| Idempotent insert: ignore if already exists | `.doNothing()` |
| Upsert: create if new, update if exists | `.doUpdate()` (no args = auto-update all non-conflict columns) |
| Selective upsert: update only specific fields | `.doUpdate({ col: value })` |
| Conditional upsert: only update if a condition holds | `.doUpdate({ col: value }, whereCondition)` |

`.doNothing()` compiles to `ON CONFLICT DO NOTHING` — the entire row is left unchanged on a conflict. It is the correct choice for "insert if not exists" patterns where updating the existing row would be incorrect (e.g., first-write-wins semantics).

---

## Insert or upsert from a batch

`orm.insert(table).from(batch)` and `orm.upsert(table).from(batch)` use an
`orm.batchValues(...)` reference as the INSERT's `SELECT`. Both write
methods refuse plain source cells shaped like `{ kind: 'param', value }`
or `{ kind: 'ref', column, outer: true }`. Use `values()` to write those
documents directly. Explicit conflict SET assignments follow the
[assignment value rules](#values).

A batch column is declared without a length (`varchar`, `bpchar`,
`varbit`, `pg_catalog.bit`). The target column applies PostgreSQL's
assignment rule, which drops excess trailing spaces and rejects values
that exceed the length.

```typescript
import { createOrm, eq, outerRef, existsSubquery, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  symbols: { id: { type: 'integer', primaryKey: true } },
  embeddings: {
    symbol_id: { type: 'integer', primaryKey: true },
    model: { type: 'text', primaryKey: true },
    chunk_index: { type: 'integer', primaryKey: true },
    vector: { type: 'text', dbType: 'vector' },
  },
});
const vectors = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const batch = vectors.batchValues(
  [[1, 2], ['m', 'm'], [0, 0], ['[1,2]', '[3,4]']],
  ['symbol_id', 'model', 'chunk_index', 'vector'],
  ['integer', 'text', 'integer', 'vector'],
);

// Upsert the batch rows whose symbol exists, on the composite key, returning the keys.
const { sql } = vectors.upsert('embeddings')
  .from(batch)
  .where(existsSubquery(vectors.withoutDefaultFilters().select('symbols').where(eq('id', outerRef('batch.symbol_id')))))
  .onConflict(['symbol_id', 'model', 'chunk_index'])
  .doUpdate()
  .returning(['symbol_id'])
  .dump();

if (
  sql !==
  'INSERT INTO embeddings (symbol_id, model, chunk_index, vector) SELECT batch.symbol_id, batch.model, batch.chunk_index, batch.vector FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS symbol_id, pg_catalog.unnest(CAST($2 AS text[])) AS model, pg_catalog.unnest(CAST($3 AS integer[])) AS chunk_index, pg_catalog.unnest(CAST($4 AS vector[])) AS vector) AS batch WHERE EXISTS (SELECT 1 FROM symbols AS symbols_sq WHERE symbols_sq.id = batch.symbol_id) ON CONFLICT (symbol_id, model, chunk_index) DO UPDATE SET vector = excluded.vector RETURNING embeddings.symbol_id AS symbol_id'
) {
  throw new Error('the batch upsert did not compile as documented');
}
```

For projected bodies in existing code, choose the [existence test you intend](./exists-vs-exists-subquery#migrate-a-projected-existence-body) and verify the affected rows before running the write.

- **The source is a batch, or inside a `withCte` chain a CTE name of the chain, with `{ columns }`.** A table name, a table ref or a query passed to `.from()` is refused: a table or a query is not an insert source; name a query with `withCte(name).as(query)`. `.values()` and `.from()` cannot both be given.
- **Columns.** The inserted columns are the batch's columns (plus `ord` with `{ ordinality: true }`), or the `columns` option of `.from(batch, { columns })`, in the order the INSERT lists them. A batch holds only the inserted columns, and each batch column's declared type matches its target column's type: aliases are equal (`integer`, `int4`, `pg_catalog.int4`), and a modifier, when the batch gives one, must be the target's (`vector` and `vector(3)` fit a `vector(3)` column, `vector(4)` does not). A bare `char` or `bit` means width 1, so it does not fit a `char(5)` or `bit(4)` column. A custom type is declared as the model renders it (schema-qualified when the model qualifies it). For a type of `public` whose name needs no quotes, the schema may be left out: `status` for a column of type `public.status` is that type, and the cast names its schema. The column's type wins over a built-in type of the same name: for a column of type `public.int4`, `int4` is that type, `integer` is refused, and the aliases and implicit widths of built-in types do not apply. `batchValues()` refuses a type name written with quotes. A target column of an array type is refused.
- **Lengths.** The batch's declared type is the read's explicit cast, and a cast to a length shortens a value before the target column could refuse it. So a batch column declared with a length, `varchar(n)`, `char(n)`, `bit(n)` or `varbit(n)` in any spelling (`character varying(n)`, `character(n)`, `nchar(n)`, `bit varying(n)`, `pg_catalog`-qualified, a bare `char` or `bit` included), is refused by name, with the unbounded type to declare instead. Other modifiers apply as declared: a `numeric(p,s)` or `timestamp(p)` rounds as the assignment would, and an extension type's modifier is kept.
- **What a `where()` on the batch sees.** It reads the batch's declared, unbounded value, not the value the column will store: a `char` value is not yet blank-padded for `like()`, and excess trailing spaces are not yet dropped. The batch's arrays are decoded before the filter runs, so a cell that is not a valid value of its declared type fails the statement even on a row the filter leaves out; a declared precision is applied when PostgreSQL evaluates the cast, so a `numeric(p,s)` value that overflows it can fail the statement on such a row as well. A subquery in the filter reads the table as it was before the statement, so it does not see the rows the same statement inserts.
- **When PostgreSQL reads the batch.** When PostgreSQL evaluates a one-dimensional column array, the check rejects a top-level JavaScript `null` or `undefined` that decoded as a non-NULL value under `array_nulls=off`. A literal string `'NULL'` keeps its normal type conversion, and the check leaves nested cells alone. After successful array decoding, an `inArray('id', [])` filter PostgreSQL proves false before reading the batch skips the check and writes nothing. An element type such as `integer` can reject bare `NULL` during decoding even with that filter.
- **One statement.** The batch is one INSERT: with `doUpdate()`, two batch rows with the same conflict key fail the statement with PostgreSQL's `ON CONFLICT DO UPDATE command cannot affect row a second time` whenever the first of them inserted the row, whatever the `doUpdate` condition, and when both would update an existing row; send them in separate batches.
- **A CTE source.** In the callback of `orm.withCte(…).query()`, `db.insert(table)` and `db.upsert(table)` read a CTE of the chain with `.from(name, { columns })` ([Named queries with `withCte`](./subqueries#named-queries-with-withcte)). `columns` is required: the INSERT lists them, and the CTE is read as `db.select(name).columns(columns)` reads it, so under `snake_case` a camelCase name is read at its physical label. Until the outputs of a CTE are taken from its compiled SQL (#1237), two bounds apply. A joined column or an expression with no alias in the body cannot be listed: give it an alias (`exprRef('n.postId').as('postId')`). A body over a CTE that selects the same field twice is refused: drop the duplicate or alias the outputs apart. Likewise, `columns([])` in a body over a CTE does not keep that CTE's `snake_case` labels: omit `.columns([])` there.

  ```typescript
  import { createOrm, eq, schema } from '@dbsp/core';
  import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

  const library = schema({
    posts: { id: { type: 'integer', primaryKey: true }, score: 'integer', title: 'text' },
    archive: { id: { type: 'integer', primaryKey: true }, score: 'integer', title: 'text' },
  });
  const orm = createOrm({ schema: library, adapter: createPgCompileOnlyAdapter() });

  // Copy the posts scored 0 into archive, keeping an archived row on conflict.
  const { sql: chainSql, params } = orm
    .withCte('fresh')
    .as(orm.select('posts').columns(['id', 'score', 'title']).where(eq('score', 0)))
    .query((db) =>
      db
        .upsert('archive')
        .from('fresh', { columns: ['id', 'score', 'title'] })
        .onConflict(['id'])
        .doNothing(),
    )
    .dump();

  if (
    chainSql !==
      'INSERT INTO archive (id, score, title) WITH fresh AS (SELECT posts.id, posts.score, posts.title FROM posts WHERE posts.score = $1) SELECT fresh.id, fresh.score, fresh.title FROM fresh ON CONFLICT (id) DO NOTHING' ||
    JSON.stringify(params) !== '[0]'
  ) {
    throw new Error('the chain upsert did not compile as documented');
  }
  ```

- **The read.** `.where()` keeps the source rows it matches; successive calls combine with AND. The batch is read as the same `orm.from(batch)` read would be: a subquery in `.where()` keeps its table's default filter. Query hooks (`beforeQuery`) do not run for this embedded read.
- **Conflicts.** `.onConflict()`, `.onConflictConstraint()`, `.doUpdate(set?, where?)` and `.doNothing()` work as with `.values()`, and the conflict action follows the mutation contract (no ambient default filter). `doUpdate()` without a set assigns, from `excluded`, the inserted columns that are not conflict columns, or every inserted column under a constraint target, the primary key included.
- **Limits.** `maxBatchSize` applies to batch and `.values()` sources. A CTE source does not have a known row count during compilation and cannot use this option. For `.fromUnnest(columns, types)`, declare the PostgreSQL type of each source column. PostgreSQL then applies the target's assignment conversions. Use `json` or `jsonb` for JSON array cells in `fromUnnest`. Use a typed SQL source with individual values for native array cells or types with non-comma array delimiters such as `box`. Direct batch writes reject empty batches, unequal array lengths, non-JSON array cells, non-comma delimiter types, binary cells outside `bytea`, and cells that customize serialization. Use `.values()` for those cases. Give the batch an alias distinct from model table names.
- **Hooks.** A typed `fromUnnest` call captures the column names, outer arrays and type declarations together. `beforeMutation` observes an `insert_select` or `upsert_select` intent with read-only CTE declarations and outer arrays. Nested cell objects retain their original references.

### Numeric comparisons

PostgreSQL compares a `numeric` column with the exact decimal input sent for a
JavaScript number. Matches that depended on rounding through `float8` disappear.
To compare deliberately at double precision, bind `[0.1]` as `$1` and cast
both operands in SQL.

```sql
SELECT id
FROM measurements
WHERE amount::double precision = ANY($1::double precision[]);
```

For a `real` column, PostgreSQL binds the members of an `ANY` array as `real`.
A JavaScript `0.1` then matches a row stored as `0.1::real`. Use the explicit
double-precision comparison above when you need double-precision semantics.

For narrow integer columns, every member of an inferred array must fit the
column's PostgreSQL type. Filter out invalid members or write a comparison
with a wider, explicitly chosen type.

For columns declared as `char(n)`, PostgreSQL ignores trailing spaces when
matching JavaScript strings. Pass `{ duplicateMatchCheck: true }` to `batchSet`
to reject a batch with multiple keys that match the same row. To make trailing
spaces in the input significant, cast the column and the operand to `text` in
an ordinary update.

## Safety Rules

| Builder | Safety rule |
|---------|-------------|
| `orm.update()` | Requires `.where()` — throws `UnsafeOperationError` without it |
| `orm.delete()` | Requires `.where()` — throws `UnsafeOperationError` without it |
| `orm.updateAll()` | No WHERE required — explicit opt-in for full-table update |
| `orm.deleteAll()` | No WHERE required — explicit opt-in for full-table delete |
| Update or delete intent given to `PgAdapter` | Requires `where`, or `allowAll: true` to write every row — throws `UnsafeOperationError` otherwise |
| `values()` / `doUpdate()` / `set()` | Column keys and value types are checked; INSERT requiredness remains database-enforced until default/serial metadata is modeled |

These rules prevent silent data loss from forgotten filter conditions.

`PgAdapter` applies the same rule to an intent compiled without the builders. An intent that names an undeclared table or column can get that error first:

```typescript
import { schema, UnsafeOperationError } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const blog = schema({
  posts: { id: { type: 'integer', primaryKey: true }, title: 'string' },
});
const adapter = createPgCompileOnlyAdapter({ model: blog.model });

let refused = false;
try {
  adapter.compileDelete({ type: 'delete', table: 'posts' });
} catch (error) {
  refused = error instanceof UnsafeOperationError;
}
if (!refused) throw new Error('A delete without where was compiled');

const everyRow = adapter.compileDelete({
  type: 'delete',
  table: 'posts',
  allowAll: true,
});
if (everyRow.sql !== 'DELETE FROM posts') throw new Error(everyRow.sql);
```

---

## Observability with dump()

All mutation builders support `.dump()` — inspect the SQL and parameters without executing:

```typescript
const { sql, params } = orm.insert('users')
  .values({ name: 'Alice', email: 'alice@example.com' })
  .dump();

console.log(sql);
// INSERT INTO users (name, email) VALUES ($1, $2)

console.log(params);
// ['Alice', 'alice@example.com']
```

This works even without a database connection (compile-only mode). See [Observability](./observability) for more on `dump()`.
