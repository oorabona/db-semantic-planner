# SQLite adapter

This private workspace package requires Node.js 22.16 or newer on the 22 line,
or Node.js 24 or newer. The caller owns the database returned by
`openSqliteDatabase()` and closes it.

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
