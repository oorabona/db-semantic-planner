---
title: Multi-tenant Isolation
---

# Multi-tenant Isolation

db-semantic-planner supports schema-per-tenant isolation via `orm.withSchema()`.

## Usage

```typescript
const tenantOrm = orm.withSchema('acme_corp');
const users = await tenantOrm.select('users').dump();
// SQL: SELECT * FROM "acme_corp"."users"
```

The scoped ORM prefixes the table names it generates in queries, mutations, and DDL operations. The schema name is validated as an identifier. Caller-authored `orm.sql()` text is passed through unchanged. PostgreSQL resolves unqualified names using the session's `search_path`, so qualify table names when a statement must target a specific schema.

## How it works

- `withSchema()` returns a new ORM instance scoped to that schema
- ORM-generated table references use `"schema"."table"`
- Parameter binding is used for all values — schema names are quoted identifiers
- DDL helpers (truncate, vacuum, indexes) respect the schema scope

See the [DDL Helpers guide](/guide/ddl-helpers) for schema-aware DDL operations.
