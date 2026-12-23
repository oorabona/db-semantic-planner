---
title: Schema Definition
---

# Schema Definition

The schema is the foundation of dbsp. It describes your tables, columns, and relations in TypeScript. The planner uses it to auto-resolve includes, choose join strategies, and provide full type inference from schema to query results.

## Two Forms of Column Definitions

Columns can be defined as a **shorthand string** (just the type) or as an **object** with options:

```typescript
// doctest: skip — illustrative data/type literal fragment (not executable code)
// Shorthand — simplest form
name: 'string',

// Object — with options (nullable, unique, default, primaryKey, etc.)
email: { type: 'string', unique: true },
content: { type: 'text', nullable: true },
id: { type: 'uuid', primaryKey: true },
```

## Example Schema

Here is a typical blog schema with users, posts, and comments:

```mermaid
erDiagram
    users {
        uuid id PK
        string name
        string email UK
        boolean active
        timestamp createdAt
    }
    posts {
        uuid id PK
        string title
        text content "nullable"
        boolean published
        uuid authorId FK
        timestamp createdAt
    }
    comments {
        uuid id PK
        string text
        uuid postId FK
        uuid authorId FK
        timestamp createdAt
    }
    users ||--o{ posts : "has many"
    users ||--o{ comments : "has many"
    posts ||--o{ comments : "has many"
```

In dbsp:

```typescript
import { schema, ref } from '@dbsp/core';

const db = schema({
  users: {
    id: 'uuid',
    name: 'string',
    email: 'string',
    active: 'boolean',
    createdAt: 'timestamp',
  },
  posts: {
    id: 'uuid',
    title: 'string',
    content: { type: 'text', nullable: true },
    authorId: ref('users'), // foreign key -> users.id
    published: 'boolean',
  },
});
```

## Column Types

| Type | PostgreSQL | Notes |
|------|------------|-------|
| `'string'` | `text` | |
| `'text'` | `text` | |
| `'integer'` | `integer` | |
| `'bigint'` | `bigint` | |
| `'decimal'` | `decimal` | |
| `'uuid'` | `uuid` | |
| `'boolean'` | `boolean` | |
| `'timestamp'` | `timestamptz` | |
| `'date'` | `date` | |
| `'time'` | `time` | |
| `'json'` | `jsonb` | Set `dbType: 'pg_catalog.json'` to create a `json` column. |
| `'jsonb'` | `jsonb` | |

Use `{ type: 'text', nullable: true }` for nullable columns.

## Relations

Use `ref()` to define foreign key relationships. The planner auto-infers `belongsTo` (N:1) and `hasMany` (1:N) directions from FK placement.

```typescript
// doctest: skip — illustrative data/type literal fragment (not executable code)
// Simple FK — targets the primary key of the referenced table
authorId: ref('users'),

// Optional FK (nullable)
editorId: ref('users', { nullable: true }),

// 1:1 relation (unique FK)
profileId: ref('users', { unique: true }),

// Custom relation names
createdById: ref('users', { as: 'creator', inverse: 'createdPosts' }),

// Cascade on delete
authorId: ref('users', { onDelete: 'CASCADE' }),

// Self-referential (hierarchies) — roles are required
parentId: ref('categories', {
  nullable: true,
  roles: { parent: 'parent', children: 'children' },
}),
```

### ref() Options

| Option | Description |
|--------|-------------|
| `nullable` | Make the FK optional (0..N instead of 1..N) |
| `unique` | Make the relation 1:1 instead of N:1 |
| `onDelete` | `'CASCADE'`, `'SET NULL'`, `'RESTRICT'`, `'NO ACTION'` |
| `onUpdate` | Same options as `onDelete` |
| `as` | Custom name for this relation direction |
| `inverse` | Reverse relation name on the target table, either as a string or as `{ name: string; many: boolean }` on a column FK |
| `roles` | Required for self-referential tables: `{ parent, children }` |

The planner uses these relations to auto-resolve `.include()` calls and choose optimal join strategies.

---

## Type safety guarantees

The schema you pass to `createOrm()` drives full TypeScript inference from schema definition to query result. Understanding how this inference works helps you avoid the subtle type loss patterns that defeat it.

### schema() and ModelIR

`@dbsp/core` uses `schema({ ... })` as the public schema authoring API. The object returned by `schema()` keeps the original TypeScript definition for inference and includes a compiled `ModelIR` for the planner.

Pass that `Schema<T>` object directly to `createOrm({ schema })`:

```typescript
// doctest: typecheck
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  users: {
    id: 'uuid',
    email: { type: 'text', unique: true },
  },
  posts: {
    id: 'uuid',
    authorId: ref('users', { as: 'author', inverse: { name: 'posts', many: true } }),
    title: 'text',
  },
} as const);

const orm = createOrm({ schema: db, adapter: createPgAdapter(pool) });
```

The planner consumes the compiled model, while TypeScript keeps the literal table and column definitions available for query result inference.

On each table, choose distinct declared relation names for foreign key aliases and inverses, self-reference roles, and many-to-many relations. The aliases and inverses of a table-level foreign key constraint claim names only when the constraint creates a navigable relation. `schema()` rejects empty names, names containing a dot, `*`, inherited `Object.prototype` names, and the ORM table helpers `truncate`, `vacuum`, `storageSize`, `alterColumn`, and `indexes`. It also rejects a declared name that conflicts with a column, another relation name, or a qualified relation key. Many-to-many declarations use own keys. In a JavaScript object literal, `__proto__: value` sets the prototype, while `['__proto__']: value` defines an own key that `schema()` rejects. Use `roles` by itself on a self-referencing column foreign key. Table-level foreign key constraints cannot declare `roles`.

The table maps infer relations from string-keyed tables and columns in the schema type. Every possible type of the column must be a `ref()` declaring the same literal target, name, and cardinality. A literal `as` exposes `belongsTo`. An object `inverse` exposes `hasMany` for `many: true` and `hasOne` for `many: false`. Literal `parent` and `children` roles expose their direct relations. String inverses and derived names remain available through their existing runtime paths and string APIs. When `posts` has an author and an editor foreign key to `users`, pass the canonical names such as `exists('author')` and `include('editor')` to select the intended relationship.

`schema()` checks `many` against the foreign key's actual cardinality before publishing a table map. Table constraints use own enumerable string table names and reject the object form. Use `many: false` for an FK such as `userId: ref('users', { unique: true, inverse: { name: 'profile', many: false } })` and `many: true` for a regular author FK.

`getSchemaFromDb()` infers both directions of every foreign key declared between the tables it reads; the copy a partition inherits from its parent table is not one of them. The `belongsTo` relation takes the first foreign key column without its `_id` or `Id` suffix, and the `hasMany` relation takes the name of the referencing table. When several foreign keys derive one name, the first in the order of constraint name, then referencing table, keeps it. The others become `<name>_<target table>` for `belongsTo` and `<belongsTo name>_<referencing table>` for `hasMany`: with `posts.author_id` and `posts.editor_id` both referencing `users`, `users` has `posts` for the author and `editor_posts` for the editor. In these longer names a dot becomes an underscore, and a number from 2 follows when a column, a referenced table or another relation already has the name. When two relations of a table target the same table, `include()` and `exists()` need the relation name instead of the table name.

Table-map types follow the schema definition's static type. Keep the literal table and column definitions available to inference. A type argument, annotation, `Pick`, or cast that describes a different schema is a claim made by the caller.

### TypeScript inference flow

The `schema()` function is generic over `T` (the definition object). This allows TypeScript to:

1. Infer the row type `UserRow` from the column definitions
2. Narrow the return type of `orm.select('users')` to `QueryBuilder<UserRow>`
3. Narrow `.columns(['id', 'name'])` to `QueryBuilder<Pick<UserRow, 'id' | 'name'>>`

The key requirement is that the schema definition is passed **with `as const`** to preserve the literal types that TypeScript needs for the inference chain:

```typescript
// doctest: skip — illustrative type inference note
const db = schema({
  users: { id: 'uuid', name: 'string', email: 'string' },
} as const);  // ← as const is required for full inference

const orm = createOrm({ schema: db, adapter });

// TypeScript infers: QueryBuilder<{ id: string; name: string; email: string }>
const q = orm.select('users');

// TypeScript infers: QueryBuilder<{ id: string; name: string }>
const narrow = q.columns(['id', 'name']);
```

Without `as const`, TypeScript widens string literals to `string`, losing the column-level type information that makes `.columns()` narrowing work.

### Strict mode

Pass `strictMode: true` to `createOrm()` to enable additional runtime checks. In strict mode, referencing a column or table name that does not exist in the schema throws at query-build time rather than at SQL execution time:

```typescript
// doctest: skip — strict mode behavior
const orm = createOrm({ schema: db, adapter, strictMode: true });

// Throws at build time in strict mode: "Column 'nonexistent' does not exist on table 'users'"
orm.select('users').where(eq('nonexistent', 'value'));
```

Strict mode is recommended for development and CI. You can disable it in production if you have validated all query paths in tests.

### Type safety across `withSchema()`

`orm.withSchema('tenant_123')` returns a new `OrmInstance` with the same type inference as the original. Builders that compile SQL through the ORM use the configured schema. For `orm.sql()`, the caller supplies the SQL text and its table names.

```typescript
// doctest: skip — withSchema type safety
const tenantOrm = orm.withSchema('tenant_123');

// Same type inference as orm.select('users')
const users = await tenantOrm.select('users').all();
// SQL: SELECT ... FROM "tenant_123"."users"
```

Type inference is not narrowed by schema name — the TypeScript row types are identical whether or not a schema prefix is applied.
