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

### 4. Multi-dialect support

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

- `using` and `withCheck` are raw SQL strings and are not parameterized. `validateSqlExpression` lexically rejects semicolons, `--`, `/*`, `*/`, `$$`, and backslashes, including when those tokens occur inside quoted literals; it does not parse PostgreSQL expression syntax.
- Policy names must be unique per table
- `PERMISSIVE` is the default; set `permissive: false` for `RESTRICTIVE` policies
- Introspection reads from `pg_policy` catalog — requires appropriate privileges
- `dbsp introspect` does not write row-level security or policies in the schema file; add them by hand
- Phase ordering: RLS enable (phase 17) runs before policy creation (phase 18) — never reversed
- Changed policies are replaced (DROP + CREATE), not altered — no `ALTER POLICY` is emitted
