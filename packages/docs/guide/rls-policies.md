---
title: Row-Level Security Policies
---

# How to Use Row-Level Security Policies

Row-Level Security (RLS) lets PostgreSQL decide which rows each database role reads and writes. Use it when you need tenant isolation, or a filter for each role, in the database and not only in the program.

Only the PostgreSQL adapter knows RLS. A schema declares it with `withRowSecurity()` of `@dbsp/adapter-pgsql`, around `schema()` of `@dbsp/core`.

## Steps

### 1. Declare the policies

```typescript
import { schema } from '@dbsp/core';
import {
  createPgPhysicalModel,
  generateDDL,
  withRowSecurity,
} from '@dbsp/adapter-pgsql';

const hr = withRowSecurity(
  schema({
    employees: { id: 'uuid', tenantId: 'uuid', name: 'text' },
  } as const),
  {
    employees: {
      policies: [
        {
          name: 'Tenant rows',
          roles: ['app_user'],
          using: "tenant_id = current_setting('app.tenant')::uuid",
          withCheck: "tenant_id = current_setting('app.tenant')::uuid",
        },
      ],
    },
  },
);

const model = createPgPhysicalModel({
  mode: 'logical',
  model: hr.model,
  schema: 'public',
  dbCasing: 'snake_case',
});
expect(generateDDL(model).slice(-2)).toEqual([
  'ALTER TABLE "public"."employees" ENABLE ROW LEVEL SECURITY;',
  'CREATE POLICY "Tenant rows" ON "public"."employees" AS PERMISSIVE FOR ALL TO "app_user"'
    + " USING (tenant_id = current_setting('app.tenant')::uuid)"
    + " WITH CHECK (tenant_id = current_setting('app.tenant')::uuid);",
]);
```

The entry of a table has:

| Key | Value |
|---|---|
| `policies` | required: all the policies of the table. `[]` says that it has none: with RLS on, PostgreSQL then gives no row to a role that the policies apply to. |
| `enabled` | `false` when RLS is off, and PostgreSQL then ignores the policies. On by default. |

A policy has:

| Key | Value |
|---|---|
| `name` | unique in its table. It is the name in the database, as written: `dbCasing` does not change it. |
| `command` | `'ALL'`, the default, `'SELECT'`, `'INSERT'`, `'UPDATE'` or `'DELETE'` |
| `roles` | the roles that the policy applies to; all roles by default |
| `using` | the SQL condition on the rows that a command reads, changes or deletes |
| `withCheck` | the SQL condition on the rows that a command writes |
| `permissive` | `false` for a `RESTRICTIVE` policy |
| `boundTo` | written by `dbsp introspect`: [the schema that the policy uses](./schema.md#names-in-an-introspected-schema) |

`using` and `withCheck` are SQL and dbsp does not change the names in them: write the names of the database. With `snake_case`, the column `tenantId` is `tenant_id` there.

`withRowSecurity()` refuses a table that the schema does not have, a key that it does not know and a value of another type, and names them. It returns a new schema and leaves the given one as it is. Queries do not change: PostgreSQL applies the policies.

A table without an entry is not managed: dbsp creates it without RLS, and does not compare its RLS with the database.

### 2. Create the tables

dbsp writes the SQL, and you execute it. `migratePg()`, `dbsp migrate` and `dbsp apply` refuse a change of RLS, also for a table that they would create: a policy that fails would leave its table open.

On a new database, execute the SQL of `generateDDL()` in one transaction. With the CLI, for a PostgreSQL schema and roles that exist:

```bash
set -o pipefail
dbsp generate ddl --schema schema.ts --schema-name hr \
  | psql --single-transaction --set ON_ERROR_STOP=1 --file=- "$DATABASE_URL"
```

Use the same file, schema name and casing as for the other commands. When the file does not export `dbCasing`, add `--casing none`: `generate ddl` then uses `snake_case` by default, and the other commands keep the names as they are.

### 3. Change the policies

On an existing database, write the change yourself, then check it with [`dbsp verify`](./cli-usage.md). `compareSchemata()` and `comparePgDatabaseSchema()` give the differences, and `generateMigrationSQL()` writes SQL for them:

- RLS that is on or off in one side only: `ALTER TABLE … ENABLE` or `DISABLE ROW LEVEL SECURITY`.
- A policy to add or to remove: `CREATE POLICY` or `DROP POLICY`.
- A policy that changes: `DROP POLICY` then `CREATE POLICY`, never `ALTER POLICY`. Execute these two statements in one transaction: between them, the table does not have the policy.
- A new type of a column that a policy names: PostgreSQL refuses it while the policy is there, and dbsp does not remove a policy that does not change. In one transaction, drop the policy, change the type, and create the policy again.
- A policy that the database limits to roles and that the schema declares without `roles`: `policy_roles_undeclared`, for which dbsp writes no SQL. `generateMigrationSQL()` and `generateDownSQL()` throw `PolicyRolesUndeclaredError`, unless they refuse another change first, and `dbsp verify` reports an error. The message gives the roles of the database: write them in `roles` to keep them, or write `roles: ['public']` to open the policy to all roles. With `includeDestructive: false`, both functions leave the policy as it is and treat the other changes as they do without this policy.

`DROP POLICY` and `DISABLE ROW LEVEL SECURITY` are destructive, and so is the `CREATE POLICY` of a policy that changes, because PostgreSQL refuses it while the old policy is there. `includeDestructive: false` leaves them out of the SQL, and the changes of the comparison still list them with `destructive: true`. A new policy and `ENABLE ROW LEVEL SECURITY` stay. Before you execute this SQL, read the changes that it leaves out: a new permissive policy beside a restrictive policy that stays as it was can open rows that the whole schema would not. A new collation stays too, and PostgreSQL refuses it for a column that a policy of the database names: change that policy first.

The migration SQL enables RLS before it creates the policies.

```typescript
import { schema } from '@dbsp/core';
import {
  compareSchemata,
  createPgPhysicalModel,
  generateMigrationSQL,
  withRowSecurity,
  type PgPolicy,
} from '@dbsp/adapter-pgsql';

const withPolicies = (policies: PgPolicy[]) =>
  createPgPhysicalModel({
    mode: 'logical',
    model: withRowSecurity(schema({ notes: { id: 'integer' } } as const), {
      notes: { policies },
    }).model,
    schema: 'public',
  });

const wanted = withPolicies([{ name: 'own', command: 'SELECT', using: '(id > 0)' }]);
const current = withPolicies([]);
expect(generateMigrationSQL(compareSchemata(wanted, current))).toEqual([
  'CREATE POLICY "own" ON "public"."notes" AS PERMISSIVE FOR SELECT USING ((id > 0));',
]);
```

PostgreSQL stores a condition in its own form: `tenant_id = 'a'` becomes `(tenant_id = 'a'::text)`. When only the text of the conditions differs, a comparison with a database asks PostgreSQL whether the declared policy is the stored one, on temporary views that it rolls back, and shows no difference when the answer is yes. It shows a difference when there is no answer:

- the role has no `TEMP` right on the database or no `USAGE` right on a schema that the condition names, the session is read-only, or an event trigger refuses the view;
- PostgreSQL or dbsp refuses the condition, or it has a form that dbsp does not compare, such as a comparison of two rows or a window function;
- `compareSchemata()`, which has no connection, and `canonicalizeExpressions: false` compare the text only.

In these cases, write the condition as PostgreSQL stores it, which `dbsp introspect` gives.

Two conditions with the same text are taken as the same, without a question to PostgreSQL. If somebody adds a function with the name of one that the policy calls and with other argument types, the text can then name the new function while the policy still calls the old one. On a connection with `extra_float_digits` at 0 or less, PostgreSQL rounds the floating-point constants that it gives, and a declared constant equal to the rounded one shows no difference.

The RLS of a partitioned table is read and compared like that of any other table. The option `FORCE ROW LEVEL SECURITY` cannot be declared: a warning of `dbsp introspect` names the tables that have it.

To read the RLS of a database, use `introspect()` of the adapter, whose tables have `rowSecurity`, or `dbsp introspect`, whose file has the call of `withRowSecurity()`. That file imports `@dbsp/adapter-pgsql`, so its project must have this package. The file does not create the roles, nor a function or a table that it leaves out: they must exist where you execute the SQL.

### 4. Read under a policy

A policy applies to the role that runs the query. It does not apply to a superuser, to a role with `BYPASSRLS`, or to the owner of the table unless the table has `FORCE ROW LEVEL SECURITY`. A program that connects as one of these takes another role, and gives the tenant, for one transaction with `setTransactionParameters()`:

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { createOrm, schema } from '@dbsp/core';
import { createPgAdapter, setTransactionParameters } from '@dbsp/adapter-pgsql';

// Once, as an administrator:
await pool.query('CREATE ROLE app_reader');
await pool.query('CREATE TABLE invoices (id int PRIMARY KEY, tenant text NOT NULL)');
await pool.query("INSERT INTO invoices VALUES (1, 'a'), (2, 'b'), (3, '')");
await pool.query('ALTER TABLE invoices ENABLE ROW LEVEL SECURITY');
await pool.query("CREATE POLICY tenant_rows ON invoices USING (tenant = NULLIF(current_setting('app.tenant', true), ''))");
await pool.query('GRANT SELECT ON invoices TO app_reader');

const invoicesDb = schema({
  invoices: { id: { type: 'integer', primaryKey: true }, tenant: 'text' },
} as const);
const invoicesOrm = createOrm({ schema: invoicesDb, adapter: createPgAdapter(pool) });

try {
  // In the program, for each request, with a tenant the user may read:
  const read = (tenant?: string) =>
    invoicesOrm.transaction(async (tx) => {
      await setTransactionParameters(tx, {
        role: 'app_reader',
        // Always set it, to replace a value that the connection could have.
        'app.tenant': tenant ?? '',
      });
      return tx.select('invoices').all();
    });

  expect(await read('a')).toEqual([{ id: 1, tenant: 'a' }]);
  expect(await read('b')).toEqual([{ id: 2, tenant: 'b' }]);
  // Without a tenant, the policy gives no row.
  expect(await read()).toEqual([]);
} finally {
  await pool.query('DROP TABLE invoices');
  await pool.query('DROP ROLE app_reader');
}
```

The role and the tenant go away when the outermost transaction ends, so the next user of the connection does not get them. The role that connects must be allowed to take the other one, for example with `GRANT app_reader TO app_login`. When the whole program reads with one role, connect as that role, which then needs `LOGIN`.

::: warning No default tenant on a pool that serves several
Do not give the tenant to such a pool with [`connectionParameters()`](./transactions#for-every-connection-of-a-pool). A transaction that forgets its tenant would then read the rows of the default one, without an error. Without a default, the policy above gives no row.

After a transaction that set the tenant, the parameter is an empty text on that connection, and no longer unknown. `NULLIF` in the policy makes both cases the same. Without it, a row whose tenant is empty would be read, and a conversion such as `::uuid` would fail.
:::

## Other databases

`schema()` of `@dbsp/core` refuses `policies`, `rlsEnabled` and `rowSecurity` in the options of a table, and says to use `withRowSecurity()`.

SQLite has no row-level security. `@dbsp/adapter-sqlite` refuses to create or to compare the tables of a schema that declares it. Its queries do not refuse such a schema, and apply no policy.

## Gotchas

- `using` and `withCheck` are raw SQL strings and are not parameterized: never build them from the input of a user. dbsp refuses `;`, `--`, `/*`, `*/` and a backslash outside a literal and a quoted identifier. Inside a literal they are accepted, but write a backslash in an escape string: `E'C:\\temp'`, not `'C:\temp'`, whose value depends on `standard_conforming_strings`. In an expression with one of these tokens, dbsp also refuses a `U&'…'` literal, which PostgreSQL accepts only when that setting is on. dbsp does not parse the expression.
- dbsp refuses to write SQL for a role name that holds a double quote, a backslash, an ASCII control character, `;`, `--`, `/*`, `*/` or `$$`: write such a policy by hand.
- PostgreSQL leaves out the schema of a name that the `search_path` of the reading connection finds. The SQL of a policy that was read then needs the same `search_path` where you execute it, as a CHECK constraint does.
- A policy that was read and that uses other objects of its schema, or queries its own table, is refused for another schema, as a CHECK constraint is: [the cases and what to do](/guide/schema#names-in-an-introspected-schema).
