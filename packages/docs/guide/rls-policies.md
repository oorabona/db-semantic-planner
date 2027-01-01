---
title: Row-Level Security Policies
---

# How to Use Row-Level Security Policies

Build the declared schema with `createPgPhysicalModel` before DDL or comparison.
Under a casing rule, table and policy identifiers are derived there once; policy
`USING` and `WITH CHECK` expressions remain physical SQL and are not rewritten.
Column names inside the expressions must use their database names after
`dbCasing`; identifiers inside the SQL text are not rewritten. For a `tenantId`
column under `snake_case`, write `tenant_id` in both expressions.

Row-Level Security (RLS) lets PostgreSQL enforce access control at the row level, so different database roles see only the rows they are allowed to see. Use this guide when you need multi-tenant isolation or per-role data filtering enforced at the database layer rather than in application code.

## When

When you need multi-tenant isolation or row-level access control at the database level.

## Steps

### 1. Enable RLS on a table

In your schema definition (ModelIR):

```typescript
const schema = {
  tables: {
    tenants: {
      columns: {
        id: { type: 'uuid' },
        tenant_id: { type: 'uuid' },
        name: { type: 'text' },
      },
      rlsEnabled: true,
      policies: [
        {
          name: 'tenant_isolation',
          command: 'ALL',
          roles: ['app_user'],
          using: "tenant_id = current_setting('app.current_tenant')::uuid",
          withCheck: "tenant_id = current_setting('app.current_tenant')::uuid",
        },
      ],
    },
  },
};
```

### 2. Generated SQL

```sql
ALTER TABLE "tenants" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant_isolation" ON "tenants"
  AS PERMISSIVE
  FOR ALL
  TO app_user
  USING (tenant_id = current_setting('app.current_tenant')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant')::uuid);
```

### 3. Schema migrations

`compareSchemata()` detects:

- RLS enabled/disabled changes → `ALTER TABLE ENABLE/DISABLE ROW LEVEL SECURITY`
- New policies → `CREATE POLICY`
- Removed policies → `DROP POLICY`
- Changed policies → `DROP + CREATE` (policies are replaced, not altered)
- A policy that the database limits to roles and that the schema declares without `roles` →
  `policy_roles_undeclared`, which renders no SQL. `generateMigrationSQL` and `generateDownSQL`
  throw `PolicyRolesUndeclaredError`, unless they refuse another change of the diff first;
  `migratePg` and `dbsp apply` refuse the change, and `dbsp verify` reports it as an error. The
  message gives the roles of the database: write them in `roles` to keep them, or write
  `roles: ['public']` to open the policy to all roles. With
  `includeDestructive: false`, both functions leave the policy as it is, do not disable row-level
  security on its table, and treat the other changes as they do without this policy. dbsp refuses to
  write SQL for a role name that holds a double quote, a backslash, an ASCII control character, `;`,
  `--`, `/*`, `*/` or `$$`: change such a policy by hand.

A new policy without `roles` applies to all roles, as in PostgreSQL.

The row-level security of a partitioned table is read and compared like that of any other table.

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

### 5. Multi-dialect support

RLS is gated by `supportsDDLRowLevelSecurity` capability flag:

| Adapter     | Supported |
|-------------|-----------|
| PostgreSQL  | Yes       |
| MySQL       | No (policies silently skipped) |
| SQLite      | No (policies silently skipped) |
| DuckDB      | No (policies silently skipped) |

## Key files

- `packages/types/src/model-ir.ts` — `PolicyIR` interface
- `packages/adapter-pgsql/src/ddl/ddl-generator.ts` — DDL generation
- `packages/adapter-pgsql/src/ddl/schema-diff.ts` — Schema comparison
- `packages/adapter-pgsql/src/introspection.ts` — Read existing policies from `pg_policy`

## Gotchas

- `using` and `withCheck` are raw SQL strings and are not parameterized. dbsp refuses `;`, `--`, `/*`, `*/` and a backslash outside a literal and a quoted identifier. Inside a literal they are accepted, but write a backslash in an escape string: `E'C:\\temp'`, not `'C:\temp'`, whose value depends on `standard_conforming_strings`. In an expression with one of these tokens, dbsp also refuses a `U&'…'` literal, which PostgreSQL accepts only when that setting is on. dbsp does not parse the expression.
- Policy names must be unique per table
- `PERMISSIVE` is the default; set `permissive: false` for `RESTRICTIVE` policies
- Introspection reads from `pg_policy` catalog — requires appropriate privileges
- `dbsp introspect` does not write row-level security or policies in the schema file; add them by hand
- Phase ordering: RLS enable (phase 17) runs before policy creation (phase 18) — never reversed
- A policy of a model read with `introspect()` that uses other objects of its schema, or queries its own table, is refused for another schema, as a CHECK constraint is: [the cases and what to do](/guide/schema#names-in-an-introspected-schema)
- Changed policies are replaced (DROP + CREATE), not altered — no `ALTER POLICY` is emitted
