# SQLite adapter

This private workspace package requires Node.js 22.16 or newer on the 22 line,
or Node.js 24 or newer. The caller owns the database returned by
`openSqliteDatabase()` and closes it.

## Create and inspect a schema

From a built workspace, pass the model from `schema()` to `generateDDL` and
execute the returned statements on a SQLite connection you own. `introspect`
reads that connection's `main` catalogue.
Finish any active write statement on the connection before calling
`introspect`.

```js
import { schema } from '@dbsp/core';
import { generateDDL, introspect, openSqliteDatabase } from '@dbsp/adapter-sqlite';

const employees = schema({
  employees: {
    id: { type: 'integer', autoIncrement: true },
    name: 'string',
  },
});
const database = openSqliteDatabase();
try {
  for (const statement of generateDDL(employees.model)) database.exec(statement);
  database.prepare('INSERT INTO employees (name) VALUES (?)').run('Ada');
  const observed = introspect(database);
  console.log(JSON.stringify({
    columns: observed.tables.get('employees').columns.map(({ name }) => name),
    row: database.prepare('SELECT id, name FROM employees').get(),
    warnings: observed.warnings,
  }));
} finally {
  database.close();
}
```

Generated tables use SQLite affinity and CHECK constraints for the supported
storage encodings. `introspect` reports observations it cannot represent in
`warnings` and leaves the rest of the catalogue readable. Physical column
declarations, raw default text and generated storage CHECKs remain in
`sqlite` alongside the ordinary model. A table with an unread column is
present in those facts even when it is absent from the model's `tables`.

A translated `now()` uses SQLite's statement clock, so two writes in one
transaction can receive different times. Generated clock values use six
fractional places with SQLite's millisecond precision.

## Assignment values

The internal assignment codec takes a logical column from `schema()`. The
explicit `dbType` sets the storage format. Call the codec before binding
an assignment or rendering a literal default.

Run this example from within the package's source tree.

```ts
import { schema } from '@dbsp/core';
import { openSqliteDatabase } from './src/index.js';
import { encodeSqliteValue } from './src/values/encode.js';

const definition = schema({
  invoices: { amount: { type: 'decimal', dbType: 'numeric(4,2)' } },
});
const amount = definition.model.getTable('invoices')?.columns[0];
if (!amount) throw new Error('Missing amount column');

const db = openSqliteDatabase();
try {
  db.exec('CREATE TABLE invoices (amount decimal_text(4,2))');
  db.prepare('INSERT INTO invoices VALUES (?)')
    .run(encodeSqliteValue(amount, '1.235'));
  console.log(db.prepare('SELECT amount FROM invoices').get()?.amount); // '1.24'
} finally {
  db.close();
}
```

For exact integers, use `bigint` or integer text if the value is outside
JavaScript's safe integer range. Decimals round to the declared scale before
being stored as text. Dates use `YYYY-MM-DD`. An explicit `timestamp` stores
civil time. The `timestamp` shorthand and explicit `timestamptz` store UTC
instants. The codec preserves fractional seconds up to six digits in text.

JSON document text keeps its original bytes. Use `'null'` for a JSON null and
`null` for SQL NULL. Lists keep null elements and store 64-bit integer elements
as decimal strings. The codec refuses unsupported declarations, including
custom types and single-precision floats, with the column and type in the error.
