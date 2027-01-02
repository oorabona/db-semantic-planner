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
| `'time'` | `time` | Read and written as text, for example `'12:34:56'`. |
| `'json'` | `jsonb` | Set `dbType: 'pg_catalog.json'` to create a `json` column. |
| `'jsonb'` | `jsonb` | |

Use `{ type: 'text', nullable: true }` for nullable columns.

### The type that a `dbType` gives

A `dbType` that dbsp knows decides the TypeScript type of the column, whatever its `type` says:

| `dbType` | Read as |
|----------|---------|
| `smallint`, `integer`, `oid`, `real`, `double precision`, the `serial` types up to `serial4` | `number` |
| `bigint`, `bigserial` | `bigint` |
| `numeric` | `string` |
| `boolean` | `boolean` |
| `date`, `timestamp`, `timestamptz` | `Date` |
| `json`, `jsonb` | the JSON value |
| `bytea` | `Uint8Array` |
| `interval` | an object with the parts that are not zero, such as `{ days: 1 }`, and a `toPostgres()` method |
| `point`, `circle` | `{ x, y }`, `{ x, y, radius }` |
| an array of these types (except `circle` and the `serial` types), of a text type, `uuid`, `money`, `time`, `timetz`, `inet`, `cidr`, `macaddr`, `numrange` or `regproc` | an array whose elements can be `null` |

An element of an array has the value that a column of its type has: a `bigint` in a `bigint[]`, the exact text in a `numeric[]`. `JSON.stringify()` refuses a `bigint`.

Some values do not have the type of this table:

- `infinity` in a date or a timestamp, also as an element of an array, is read as the number `Infinity`. Check the value before you call a `Date` method.
- An array of two dimensions is read as an array of arrays. Write its `dbType` with two pairs of brackets, `integer[][]`, to keep the type that `type` gives.
- With `IntervalStyle` set to `iso_8601`, an interval is read as an empty object. See [Settings that change what you read or write](./transactions).

Some values lose a part when you read them and write them back. For example, a `Date` holds milliseconds, so the microseconds of a timestamp are lost. A number in a JSON value is rounded when a JavaScript number cannot hold it. An array with another lower bound than 1, such as `[0:1]={10,20}`, is written back with the bound 1. To copy or compare these values exactly, read the column as text: `cast(exprRef('at'), 'text').as('at')`.

An array of another type is read as one text, such as `'{ok,NULL}'`, and keeps the type that `type` gives: an enum, `daterange`, `int4range`, `tstzrange` and the other ranges except `numrange`, `circle`, `xml`, `bit`, `tsvector`, `name`. To read an array, cast the column: `cast(exprRef('moods'), 'text[]').as('moods')`.

```typescript
import { createOrm, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const library = schema({
  books: {
    id: { type: 'integer', dbType: 'int8' },
    tags: { type: 'text', dbType: 'text[]' },
    loan: { type: 'string', dbType: 'interval' },
  },
});
const orm = createOrm({ schema: library, adapter: createPgCompileOnlyAdapter() });

orm.select('books').columns(['id', 'tags']).dump().sql;
// SQL: SELECT books.id, books.tags FROM books
// rows: { id: bigint; tags: (string | null)[] }[]
```

These spellings name the same type: the aliases of PostgreSQL (`int8` and `bigint`, `varchar` and `character varying`), upper or lower case, a length or a precision (`numeric(10, 2)`, `timestamp(3) with time zone`), the prefix `pg_catalog.`, and `[]` at the end. Another spelling, such as `_int4` for `int4[]` or a name between double quotes, can keep the type that `type` gives.

`serial`, `smallserial`, `bigserial` and their numbered names are words of PostgreSQL's `CREATE TABLE`, not types. In a PostgreSQL schema, `dbType: 'bigserial'` says the same as `dbType: 'int8'` with `autoIncrement: true`: an integer column that is never `NULL` and takes its values from a sequence of its own. So a creation, a comparison and a migration refuse it with `nullable: true`, and a comparison reports a column of the database that has no such sequence.

The column keeps the type that `type` gives when dbsp does not know the `dbType`: an enum, a domain, a type of an extension, a type in another schema, an array with two pairs of brackets. For those, choose the `type` that matches the value you read. A column without a `dbType` is typed by its `type` alone, even when the column in PostgreSQL has another type. A `ref()` takes the `type` of the key, not its `dbType`: give it [its own](#ref-options).

To write JSON values, declare the column with `type: 'json'` or `type: 'jsonb'`. With `type: 'string'` or `type: 'text'` and `dbType: 'jsonb'`, the value read is typed as JSON, and what you write is the JSON text.

**With your own parsers.** When you register a parser for a type, the value is what it returns, and dbsp does not know its type. Widen the `dbType` to keep the type that `type` gives:

```typescript
import { schema } from '@dbsp/core';

// The pool has a parser that returns the text of a timestamptz.
const audit = schema({
  events: { id: 'integer', at: { type: 'string', dbType: 'timestamptz' as string } },
});
// rows: { id: number; at: string }[]
```

A `bigint` or `numeric` column does not use the pool's parsers, and neither does an array of them. For a column that is not an array, `type: 'bigint'` or `type: 'decimal'` with `js` chooses the value. See [Result formats and type parsers](./production#result-formats-and-type-parsers).

### Enums and sequences of the schema

The fourth argument of `schema()` declares enums and sequences, and a column names the ones it uses:

```typescript
import { schema } from '@dbsp/core';
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';

const people = schema(
  {
    people: {
      id: { type: 'integer', primaryKey: true },
      badge: { type: 'bigint', default: { sequence: 'badge' } },
      first: { type: 'string', dbType: { enum: 'mood' }, default: 'ok' },
      past: { type: 'string', dbType: { enum: 'mood', array: true }, nullable: true },
    },
  },
  undefined,
  undefined,
  { enums: { mood: ['sad', 'ok'] }, sequences: { badge: { startWith: '41' } } },
);

const inHr = createPgPhysicalModel({ mode: 'logical', model: people.model, schema: 'hr' });
expect(generateDDL(inHr)).toEqual([
  'CREATE SEQUENCE "hr"."badge" START WITH 41;',
  `CREATE TYPE "hr"."mood" AS ENUM ('sad', 'ok');`,
  `CREATE TABLE "hr"."people" (
  "id" INTEGER NOT NULL,
  "badge" BIGINT NOT NULL DEFAULT nextval('"hr"."badge"'::regclass),
  "first" "hr"."mood" NOT NULL DEFAULT 'ok',
  "past" "hr"."mood"[],
  CONSTRAINT "pk_people" PRIMARY KEY ("id")
);`,
]);
```

PostgreSQL DDL qualifies both names with the target schema. Run `CREATE SCHEMA` first when that schema is absent.
`schema()` refuses an enum or a sequence that it does not
declare. An enum keeps the name that you give it, and `dbCasing` maps the name of a sequence. `type` gives the TypeScript
type of an enum column. A sequence default follows the declared sequence: a comparison finds a change when the database uses
another one.

The SQLite adapter also accepts `dbType: { enum: 'mood' }` on a scalar column.
It stores the label in a TEXT column, records the declaration in a named CHECK
constraint and uses declaration order in typed ordering and comparisons.
Use the same enum declaration on both columns of a comparison. SQLite
migrations can add a label after an existing one, or remove one that no row
has, and apply the change across the managed tables that use the enum in one
transaction. Use
`dbType: { enum: 'mood', array: true }` and sequence defaults with PostgreSQL.

## Primary key: its order, its name, or none

`primaryKey: true` marks the columns of the key (`isPrimaryKey: true` in a `ref()`). A table without a mark takes its column
`id`, or else all its `ref()` columns, as its key. The option `primaryKey` of the table corrects the result:

```typescript
import { schema } from '@dbsp/core';
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';

const visitsDb = schema(
  {
    visits: {
      employeeId: { type: 'integer', primaryKey: true },
      startsOn: { type: 'date', primaryKey: true },
    },
    measures: { id: 'integer', value: 'integer' },
  },
  {
    visits: { primaryKey: { columns: ['startsOn', 'employeeId'], name: 'who_when' } },
    measures: { primaryKey: false },
  },
);

expect(
  generateDDL(
    createPgPhysicalModel({ mode: 'logical', model: visitsDb.model, schema: 'hr', dbCasing: 'snake_case' }),
  ),
).toEqual([
  `CREATE TABLE "hr"."visits" (
  "employee_id" INTEGER NOT NULL,
  "starts_on" DATE NOT NULL,
  CONSTRAINT "who_when" PRIMARY KEY ("starts_on", "employee_id")
);`,
  `CREATE TABLE "hr"."measures" (
  "id" INTEGER NOT NULL,
  "value" INTEGER NOT NULL
);`,
]);
```

| Value | Effect |
|-------|--------|
| `false` | The table declares no primary key. No column can have the mark |
| `{ columns }` | All the columns of the key, in its order. The marks still say which columns they are |
| `{ name }` | The constraint's name in the database, exactly as written: `dbCasing` does not map it. PostgreSQL keeps at most 63 bytes, and a longer name is refused. Without it, the name is `pk_<table>` |

`dbsp introspect` and `getSchemaFromDb()` write the name of each key that they read, its order when the marks give another
one, and `false` for a table that has no key and would get one. When the role of the connection cannot read the whole key,
`getSchemaFromDb()` warns, writes no option for that table and gives its model no key. `schema()` can then still take a key
from a column `id` or from the `ref()` columns of the definition. A foreign key is left out, with a warning, when the role
cannot read one of its columns or, in a table of the same schema, a column that it refers to. So is a foreign key of one
column that refers to such a key, unless that column is named `id` or is unique by itself through a unique B-tree index
of that column alone, and a foreign key that refers to a key `schema()` took from a foreign key left out. To keep the key,
read the schema as the owner of the table; `SELECT` on its columns is not enough. `dbsp introspect` writes the whole key of every table that it reads.

A comparison ignores the name: a key with another name in the database is no change. `.onConflictConstraint(name)` takes the
declared name. When no constraint is declared as `pk_<table>`, with the name of the
table in the schema, it also takes that name, and uses the one that dbsp computes for the key of that table, unless another
constraint of the table has the computed name. The database must have a constraint with the computed name, and `dbsp verify`
does not check it.

A comparison never renames a key. When a key stays in the database under a name that a new object needs, such as a CHECK
constraint of the same table, or an index or a sequence of the schema, generating the SQL of the change fails and names
the key. Rename the constraint of the key in the database first. A key also stays when its removal is left out of the SQL
as destructive: the message then says so.

## Unique constraints over several columns

For one column, use `unique: true`. For several, declare the constraint in the table options, the second argument of
`schema()`. Here an employee is identified by an area and a badge number, and each access log refers to that pair:

```typescript
// doctest: typecheck
import { ref, schema } from '@dbsp/core';
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';

const accessDb = schema(
  {
    employees: {
      id: { type: 'integer', primaryKey: true },
      area: 'integer',
      badge: 'integer',
      note: { type: 'text', nullable: true },
    },
    accessLogs: {
      id: { type: 'integer', primaryKey: true },
      area: 'integer',
      badge: 'integer',
    },
  },
  {
    employees: {
      uniqueConstraints: [
        { name: 'employees_area_badge', columns: ['area', 'badge'], include: ['note'] },
      ],
    },
    accessLogs: {
      foreignKeys: [
        ref('employees', { columns: ['area', 'badge'], references: ['area', 'badge'] }),
      ],
    },
  },
);

const statements = generateDDL(
  createPgPhysicalModel({ mode: 'logical', model: accessDb.model, schema: 'hr', dbCasing: 'snake_case' }),
);

// The constraint comes after the tables and before the foreign key that needs it
expect(statements.slice(2)).toEqual([
  'ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_area_badge" UNIQUE ("area", "badge") INCLUDE ("note");',
  'ALTER TABLE "hr"."access_logs" ADD CONSTRAINT "fk_access_logs_area_badge" FOREIGN KEY ("area", "badge") REFERENCES "hr"."employees" ("area", "badge");',
]);
```

| Option | Description |
|--------|-------------|
| `name` | Required. The constraint's name in the database, exactly as written: `dbCasing` does not map it. PostgreSQL keeps at most 63 bytes, and a longer name is refused |
| `columns` | Two or more columns, in key order |
| `include` | Non-key columns stored with the key (`INCLUDE`) |
| `nullsNotDistinct` | Treat NULLs as equal (`NULLS NOT DISTINCT`) |
| `deferrable` | Let a transaction defer the check (`DEFERRABLE`) |
| `initiallyDeferred` | Defer the check by default (`INITIALLY DEFERRED`); makes the constraint deferrable |

A foreign key can reference the columns of such a constraint, unless it is deferrable.

`dbsp introspect` writes these options for the constraints it finds. Run on the database created above, it gives this
schema, which creates the same two constraints again. It names the foreign key and its relations, and the file exports it
as `dbSchema`:

```typescript
import { ref, schema } from '@dbsp/core';
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';

const dbSchema = schema({
  accessLogs: {
    id: { type: 'integer', primaryKey: true },
    area: 'integer',
    badge: 'integer',
  },

  employees: {
    id: { type: 'integer', primaryKey: true },
    area: 'integer',
    badge: 'integer',
    note: { type: 'text', nullable: true },
  }
}, {
  accessLogs: {
    foreignKeys: [
      ref('employees', { name: 'fk_access_logs_area_badge', as: 'area_ref', inverse: 'area_accessLogs', columns: ['area', 'badge'], references: ['area', 'badge'] })
    ]
  },

  employees: {
    uniqueConstraints: [
      { name: 'employees_area_badge', columns: ['area', 'badge'], include: ['note'] }
    ]
  }
});

const recreated = generateDDL(
  createPgPhysicalModel({ mode: 'logical', model: dbSchema.model, schema: 'hr', dbCasing: 'snake_case' }),
);
expect(recreated.slice(2)).toEqual([
  'ALTER TABLE "hr"."employees" ADD CONSTRAINT "employees_area_badge" UNIQUE ("area", "badge") INCLUDE ("note");',
  'ALTER TABLE "hr"."access_logs" ADD CONSTRAINT "fk_access_logs_area_badge" FOREIGN KEY ("area", "badge") REFERENCES "hr"."employees" ("area", "badge");',
]);
```

Declare every such constraint the database has. The comparison plans the removal of one the schema does not declare, as
it does for a CHECK constraint, and it is a destructive change:

```typescript
// doctest: real-db-only — compares a schema with a database
import {
  comparePgDatabaseSchema,
  createPgAdapter,
  createPgPhysicalModel,
  generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import { schema } from '@dbsp/core';

await pool.query(`
  CREATE SCHEMA unique_guide;
  CREATE TABLE unique_guide.employees (area integer NOT NULL, badge integer NOT NULL,
    CONSTRAINT employees_area_badge UNIQUE (area, badge));
`);

const planned = async (uniqueConstraints: { name: string; columns: string[] }[]) =>
  generateMigrationSQL(
    await comparePgDatabaseSchema(
      createPgAdapter(pool),
      createPgPhysicalModel({
        mode: 'logical',
        model: schema(
          { employees: { area: 'integer', badge: 'integer' } },
          { employees: { uniqueConstraints } },
        ).model,
        schema: 'unique_guide',
      }),
    ),
  );

expect(await planned([{ name: 'employees_area_badge', columns: ['area', 'badge'] }])).toEqual([]);
expect(await planned([])).toEqual([
  'ALTER TABLE "unique_guide"."employees" DROP CONSTRAINT IF EXISTS "employees_area_badge";',
]);

await pool.query('DROP SCHEMA unique_guide CASCADE');
```

dbsp computes a name for a constraint that a schema declares without one: `employees_area_code_key` for the UNIQUE
constraint of column `area_code`, `pk_employees` for a primary key without a `name`. Another object of the database can have such a name:
PostgreSQL itself calls `UNIQUE (area, code)` `employees_area_code_key`. The schema declares it under that name, and a
comparison finds no difference.

What is refused is to create the primary key or the column's constraint while another object of the schema has its name.
`generateDDL()` refuses it. A comparison refuses it when it creates the table, adds the primary key or makes the column
unique, also when the other object exists already. Rename the declared one. One case is left to PostgreSQL, which refuses
the second object: the other object is a UNIQUE constraint of several columns that the schema declares on another table.
A new column is not refused: PostgreSQL gives its constraint a free name. If that name is the one of an object that the
migration creates later, PostgreSQL refuses that object. Give the declared object another name, or, when it does not use
the new column, add it in a first migration.

`.onConflictConstraint()` finds a declared constraint by the exact name of its declaration, also when that name is a computed
one. It refuses any other spelling of a computed name that two constraints of the table have in the schema, and a computed
name that no constraint declares and that two columns share: use the columns.

A declared constraint that the database lacks is a change to apply. In three cases it is instead reported as a mismatch
that names both sides and plans nothing:

- the database has a constraint of that name with another definition;
- it has the same definition under another name, on a constraint that no other declaration already matches;
- it only has a unique index on these columns, which no index declared in the schema uses or names.

Change the declaration or the database yourself.

A partition has a copy of each constraint of its parent, and `dbsp introspect` writes both. To remove the constraint,
remove both declarations: while the schema declares the copy, the comparison reports it and does not plan the removal.
`dbsp apply` does not remove the constraint of a table that has partitions: use the SQL of `generateMigrationSQL`.

## Relations

Use `ref()` to define foreign key relationships. The planner auto-infers `belongsTo` (N:1) and `hasMany` (1:N) directions from FK placement.

```typescript
// doctest: skip — illustrative data/type literal fragment (not executable code)
// Simple FK — targets the column `id` of the referenced table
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

A `ref()` references the column `id`, or the one that `references` names, which must be a primary key or unique. It takes the type of that column. When that column is itself a `ref()`, it takes the type that column gets in the same way. Set `type` when the two columns have different types, and on one of the columns when `ref()` columns reference each other in a circle: without it they are `uuid`. TypeScript follows at most twelve `ref()` columns in a row; set `type` in a longer chain.

A foreign key to a boolean, date, time or JSON column is read with the type of that column, unless its own options set `type` or `js`. To write one that references a JSON column, pass the JSON text, for example `JSON.stringify(value)`. Here `shifts.day` is a `Date` and `shifts.endsAt` a `string`:

```typescript
import { createOrm, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const planning = schema({
  days: { id: 'integer', day: { type: 'date', unique: true } },
  shifts: { id: 'integer', endsAt: 'time', day: ref('days', { references: ['day'] }) },
});
const orm = createOrm({ schema: planning, adapter: createPgCompileOnlyAdapter() });

orm.select('shifts').columns(['day', 'endsAt']).dump().sql;
// SQL: SELECT shifts.day, shifts."endsAt" FROM shifts
// rows: { day: Date; endsAt: string }[]
```

If a date or timestamp column can hold `infinity`, check the value before you call a `Date` method: selected as a column of the query, PostgreSQL's `infinity` is read as the number `Infinity` with the default text results of `pg`.

### ref() Options

| Option | Description |
|--------|-------------|
| `nullable` | Make the FK optional (0..N instead of 1..N) |
| `unique` | Make the relation 1:1 instead of N:1 |
| `onDelete` | `'CASCADE'`, `'SET NULL'`, `'SET DEFAULT'`, `'RESTRICT'`, `'NO ACTION'` |
| `onDeleteColumns` | The columns that `'SET NULL'` or `'SET DEFAULT'` changes; every column of the key by default |
| `onUpdate` | Same options as `onDelete` |
| `match` | `'FULL'` for `MATCH FULL`: the columns of a key are all null or all set |
| `deferrable` | Let a transaction defer the check (`DEFERRABLE INITIALLY IMMEDIATE`) |
| `deferred` | Defer the check by default (`DEFERRABLE INITIALLY DEFERRED`) |
| `notValid` | Do not check the existing rows when the foreign key is added (`NOT VALID`) |
| `notEnforced` | Never check the foreign key (`NOT ENFORCED`, PostgreSQL 18 and later) |
| `dbType` | The PostgreSQL type of the column, when it is not the one that the type of the key gives, such as `'varchar(10)'`, or [an enum of the schema](#enums-and-sequences-of-the-schema). It decides [the type of the value](#the-type-that-a-dbtype-gives) as on another column. In `foreignKeys`, declare it on the columns |
| `default` | The default of the column: a value, `{ sql: '…' }` for an expression, or `{ sequence: '…' }` for the next value of a declared sequence. In `foreignKeys`, declare it on the columns |
| `name` | The constraint's name in the database, exactly as written: `dbCasing` does not map it. A foreign key that has [another name in the database](/guide/schema-versioning#keys-and-foreign-keys) is reported, not renamed |
| `schema` | The schema of a referenced table [outside the model](#a-table-in-another-schema); the table and `references` then take their database names |
| `as` | Custom name for this relation direction |
| `inverse` | Reverse relation name on the target table, either as a string or as `{ name: string; many: boolean }` on a column FK |
| `roles` | Required for self-referential tables: `{ parent, children }`, plus optional names for `ancestors` and `descendants` |

`nullable`, `js`, `type` and `references` may be chosen at run time. The row type then includes what each choice reads. A write accepts the values of every choice, because the types do not know which one runs. It accepts `null` only when every choice makes the column nullable, with two exceptions. The type of a JSON column always includes `null`. When the types know neither the column that `references` names nor a `type` or `js` option, the type is `unknown` and accepts anything. When the relation name depends on the choice, the types of `orm.tables` do not list the relation; at run time, `orm.tables` has it under the chosen name.

```typescript
import { ref, schema } from '@dbsp/core';

function buildSchema(options?: { nullable: true; as: 'editor' }) {
  return schema({
    users: { id: 'integer', name: 'text' },
    posts: { id: 'integer', reviewerId: ref('users', options) },
  });
}
// Rows: posts.reviewerId is number | string | null.
// Relation: 'editor' with the options, 'reviewer' without them.
```

The planner uses these relations to resolve the names written in `.include()` calls and choose optimal join strategies.

### Foreign key attributes

Here a department belongs to an area. Deleting a department clears the department of its employees and keeps their area,
and a transaction can insert an employee before the department:

```typescript
import { ref, schema } from '@dbsp/core';
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';

const staffDb = schema(
  {
    departments: {
      areaCode: { type: 'integer', primaryKey: true },
      code: { type: 'integer', primaryKey: true },
    },
    employees: {
      id: { type: 'integer', primaryKey: true },
      areaCode: 'integer',
      departmentCode: { type: 'integer', nullable: true },
    },
  },
  {
    employees: {
      foreignKeys: [
        ref('departments', {
          columns: ['areaCode', 'departmentCode'],
          references: ['areaCode', 'code'],
          onDelete: 'SET NULL',
          onDeleteColumns: ['departmentCode'],
          deferrable: true,
        }),
      ],
    },
  },
);

const staffDDL = generateDDL(
  createPgPhysicalModel({ mode: 'logical', model: staffDb.model, schema: 'hr', dbCasing: 'snake_case' }),
);
expect(staffDDL.at(-1)).toBe(
  'ALTER TABLE "hr"."employees" ADD CONSTRAINT "fk_employees_area_code_department_code" FOREIGN KEY ("area_code", "department_code") REFERENCES "hr"."departments" ("area_code", "code") ON DELETE SET NULL ("department_code") DEFERRABLE;',
);
```

`schema()` refuses these declarations, and says what to write: a column list that is empty, repeats a column, names a
column outside the key or comes without `'SET NULL'` or `'SET DEFAULT'`; `deferred: true` with `deferrable: false`;
`notEnforced` with `notValid`.

`dbsp introspect` writes these options for the foreign keys it finds, so the exported file creates the same definitions
again when dbsp can recreate the columns they reference with their primary key or `UNIQUE` constraint. Known limits:

- a temporal foreign key (`PERIOD`) cannot be declared: the export leaves it out and warns;
- a foreign key whose referenced columns are unique only through a separate unique index fails in an empty database,
  because `generateDDL` creates the index after the foreign key
  ([#1761](https://github.com/oorabona/db-semantic-planner/issues/1761)).

### A table in another schema

A foreign key can reference a table that the model does not declare, in another schema. Declare it in the table options,
with a type on its own columns. Write the referenced table and the columns in `references` with their exact database
names: `dbCasing` does not map them. `generateDDL` accepts only names of at most 63 bytes made of ASCII letters, digits, `_` and `$`, that start with a letter or `_`. The names in `columns` stay model names.

```typescript
// doctest: typecheck
import { ref, schema } from '@dbsp/core';
import { createPgPhysicalModel, generateDDL } from '@dbsp/adapter-pgsql';

const loginDb = schema(
  {
    loginEvents: {
      id: { type: 'integer', primaryKey: true },
      accountId: 'integer',
    },
  },
  {
    loginEvents: {
      foreignKeys: [
        ref('user_accounts', { schema: 'auth', columns: ['accountId'], references: ['account_id'] }),
      ],
    },
  },
);

const loginDDL = generateDDL(
  createPgPhysicalModel({ mode: 'logical', model: loginDb.model, schema: 'hr', dbCasing: 'snake_case' }),
);
expect(loginDDL).toContain(
  'ALTER TABLE "hr"."login_events" ADD CONSTRAINT "fk_login_events_account_id" FOREIGN KEY ("account_id") REFERENCES "auth"."user_accounts" ("account_id");',
);
```

Under `dbCasing: 'snake_case'`, `ref('userAccounts', { schema: 'auth', … })` references a table named
`"userAccounts"`. `dbsp introspect` writes the database names.

---

## Reading a schema from PostgreSQL

`getSchemaFromDb()` builds the schema from the tables of an existing database, with their columns and foreign keys. Pass
the result to `createOrm()`:

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { createOrm, getSchemaFromDb } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const livePool = new Pool({ connectionString: process.env.DATABASE_URL });
await livePool.query('CREATE SCHEMA hr');
await livePool.query('CREATE TABLE hr.departments (id int PRIMARY KEY, name text)');
await livePool.query('CREATE TABLE hr.employees (id int PRIMARY KEY, department_id int NOT NULL REFERENCES hr.departments)');
await livePool.query('CREATE TABLE hr.audit_2025 (id int PRIMARY KEY)');
await livePool.query('CREATE TABLE hr.audit_2026 (id int PRIMARY KEY)');

try {
  const liveAdapter = createPgAdapter(livePool);

  // Every table of the PostgreSQL schema `hr`, except the audit tables
  const liveDb = await getSchemaFromDb(liveAdapter, { schema: 'hr', exclude: ['audit_*'] });
  expect([...liveDb.tableNames].sort()).toEqual(['departments', 'employees']);

  const liveOrm = createOrm({ schema: liveDb, adapter: liveAdapter }).withSchema('hr');
  await liveOrm.select('employees').include('department').all();

  // Only the tables named here
  const audits = await getSchemaFromDb(liveAdapter, { schema: 'hr', tables: ['audit_*'], exclude: ['*_2025'] });
  expect([...audits.tableNames]).toEqual(['audit_2026']);
} finally {
  await livePool.query('DROP SCHEMA hr CASCADE');
  await livePool.end();
}
```

| Option | Effect |
|--------|--------|
| `schema` | The PostgreSQL schema to read. Defaults to the adapter's configured schema, then the current schema. |
| `tables` | The tables to keep. Without it, or with an empty list, all of them. |
| `exclude` | The tables to leave out, applied after `tables`. |

`tables` and `exclude` take exact names and patterns:

- `*` matches any sequence of characters: `audit_*`.
- `?` matches one character, but only in a pattern that also contains `*`: `*_202?` matches `audit_2025`. Without a `*`,
  the whole text is an exact name, so `audit_202?` matches no such table.
- A name or pattern that matches nothing is not an error. When no table is kept, the schema is empty.

A relation needs both of its tables: with `tables: ['employees']`, the relation to `departments` is absent. Table and
column names are known only when the program runs, so TypeScript does not check them. To keep a typed schema in your
code, write it with `schema()` or generate the file with `dbsp introspect`.

The adapter's own `introspect()` returns the model without building a schema. There, the option to keep tables is named
`include` instead of `tables`, tables and columns keep their database names, and the relations have
[other names](#keeping-the-names-of-the-adapter-s-introspect).

**SQLite.** `getSchemaFromDb()` also takes an adapter of the private SQLite package. It reads the `main` schema. A column type that
the file does not explain, such as `DATETIME`, leaves its table out, and `warnings` names it. See
[Read the schema of an existing file](https://github.com/oorabona/db-semantic-planner/blob/main/packages/adapter-sqlite/README.md#read-the-schema-of-an-existing-file).

### Names in an introspected schema

`getSchemaFromDb()` uses the names of the file that `dbsp introspect` writes for the same database and the same `dbCasing`.
You can start with one and move to the other without changing the names in your queries when both read the same
tables: `dbsp introspect` leaves out `_migrations`, `_prisma*` and `pg_*` by default, and `getSchemaFromDb()` does not.
Where `information_schema` shows the role a table, or a table its relations reference, only in part, the file has
columns, keys and relations that `getSchemaFromDb()` leaves out, and a relation left out can change the names of the
others. For the other tables, both have the primary keys of the database.

**Tables and columns.** With an adapter whose `dbCasing` is `snake_case`, `department_id` becomes `departmentId`, in the
schema, in queries, in writes and in rows. With `preserve`, the default, names stay as they are in the database.
`tables` and `exclude` always take the names of the database.

**Relations.** Every foreign key between two tables that are read gives a relation to each of them, also when two
constraints repeat the same key. Three kinds give none: the copy that a partition inherits from its parent table, a
temporal key (`PERIOD`), and a key with a column that the role of the connection cannot read. A schema read with
`getSchemaFromDb()` has only the columns `information_schema` shows the role, and no primary key that the role cannot read
whole: a warning names such a table, and the foreign keys left out with it are listed under
[Primary key](#primary-key-its-order-its-name-or-none). The file
that `dbsp introspect` writes has every column, keeps such a key with its relations, and warns about the columns the
role cannot select.

| Foreign keys, with `preserve` | Relations |
|--------------|-----------|
| `posts.author_id` to `users` | `author` on `posts`, `author_posts` on `users` |
| `posts.author_id` and `posts.editor_id` to `users` | `author` and `editor` on `posts`, `author_posts` and `editor_posts` on `users` |
| `assets.owner_id` to both `teams` and `vendors` | `owner_teams` and `owner_vendors` on `assets`, `owner_assets` on each of the two |
| `employees.manager_id` to `employees` | `manager`, `managers`, `ancestors` and `descendants` on `employees` |
| `employees.manager_id` and `employees.mentor_id` to `employees` | `manager`, `managers`, `manager_ancestors` and `manager_descendants`, and the same four for `mentor` |

A relation is named after the first column of its foreign key. When another foreign key could take that name, neither gets
it: both take a longer one, built from all the columns, the table or the constraint name. So a foreign key added to the
database can change the name of an existing relation, and a query that uses the former name is refused. That name never moves
to the new foreign key. In the rare case where no name is left, `getSchemaFromDb()` throws and lists the names that it tried.

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { createOrm, getSchemaFromDb } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const blogPool = new Pool({ connectionString: process.env.DATABASE_URL });
await blogPool.query('CREATE SCHEMA blog');
await blogPool.query('CREATE TABLE blog.users (id int PRIMARY KEY)');
await blogPool.query('CREATE TABLE blog.posts (id int PRIMARY KEY, author_id int REFERENCES blog.users, editor_id int REFERENCES blog.users)');
await blogPool.query('INSERT INTO blog.users VALUES (1), (2)');
await blogPool.query('INSERT INTO blog.posts VALUES (10, 1, 2)');

try {
  const blogAdapter = createPgAdapter(blogPool, { dbCasing: 'snake_case' });
  const blogDb = await getSchemaFromDb(blogAdapter, { schema: 'blog' });
  const blog = createOrm({ schema: blogDb, adapter: blogAdapter }).withSchema('blog');

  const users = await blog.select('users').include('author_posts').orderBy('id').all();
  expect(users).toEqual([
    { id: 1, author_posts: [{ id: 10, authorId: 1, editorId: 2 }] },
    { id: 2, author_posts: [] },
  ]);
} finally {
  await blogPool.query('DROP SCHEMA blog CASCADE');
  await blogPool.end();
}
```

**Declaring the schema again.** `definition`, `constraints` and `extras` are the arguments of `schema()`:
`schema(db.definition, db.constraints, undefined, db.extras)`. `extras` has the enums and the sequences that no column owns.

- A column has a `dbType` when its `type` alone would create another type: `{ type: 'integer', dbType: 'int2' }`. An enum
  or a sequence of `extras` is [named without a schema](#enums-and-sequences-of-the-schema), and another type that
  PostgreSQL does not define is written with its schema, such as `"hr".posint`. `warnings` names a column with a type
  that the DDL refuses, which has no `dbType`.
- The DDL creates the enums and the sequences of `extras`. A domain, a composite type, or a type of another schema must exist first, and
  `warnings` names it. So must a function that a CHECK constraint or a default calls, and a sequence that is left out when
  a default uses it.
- A CHECK constraint has the expression that PostgreSQL gives. One that is `NO INHERIT` or `NOT ENFORCED` is left out. One
  that is only `NOT VALID` is declared as an ordinary constraint, and a comparison proposes to validate it when the
  table keeps its name.
- A sequence has its start, increment, bounds and cycle, not its data type or its `CACHE`.

**Copying to another schema.** The enums and the sequences that the file declares are created in the schema that you name, and
the columns use those. Everything else that comes from the source schema keeps its link to it: a default or a CHECK constraint that
calls a function of that schema, a column with a domain. `extras.boundTo`, or `boundTo` in the file, lists these items with the objects
that they use. Dropping the source schema with `CASCADE` removes them from the copy. `nextval` of a text is different: each insert
looks the name up, so the insert can fail, or take its number from another sequence, when the name no longer gives the same one. While the list names an item that you
declare, `generate ddl`, `verify`, `plan`, `apply`, `migrate` and `createPgPhysicalModel()` refuse another schema and print the list.
Queries do not refuse. For each item, do one of these, then remove its entry:

- Create the object in the new schema when the file does not declare it, and write the SQL text or the `dbType` for that schema.
- For `nextval` of a text, write `default: { sequence: '…' }` with the sequence of the copy. PostgreSQL looks up such a name at
  each insert, so dbsp cannot tell which sequence it is.
- For what a declaration cannot say with a schema, such as an operator class, remove the index and create it yourself.
- To keep the link to the source, write the schema of each listed object where the SQL leaves it out, and change nothing else. PostgreSQL can leave it
  out for an object that the `search_path` of the reading connection finds, and a copy then uses the one that its own `search_path` finds.

The list does not have everything:

- `nextval` of a text inside a larger expression, such as `1 + nextval('badge'::text)`, and any other text that holds a name.
- A name that PostgreSQL does not record as used by the expression: in an array of `regclass` constants, in the type of an
  empty array or after `RETURNING` in `JSON_VALUE`, and the table of the item itself as a `regclass` constant,
  always for a CHECK constraint or an index, and beside one of its columns for a policy.
- An object of an extension. An extension is one for the whole database: dropping the schema where it is installed removes it everywhere.
- What a function does. A function of a third schema can use the source.
- A sequence that belongs to a column. A copy does not create it for a default of another column: create it first. `warnings` names it.

A file without `boundTo` is not checked.

**Policies.** A [policy](/guide/rls-policies) has its own list, `boundTo: { schema, objects }` in the policy itself, in the
file of `dbsp introspect` and in the model of the adapter's `introspect()`. The `definition` of `getSchemaFromDb()` has no
policies. dbsp refuses another schema for a policy that:

- calls a function or reads another table of the source schema, also when you share that object on purpose;
- uses such an object when the source schema is in the `search_path`: its SQL can then have the name without the schema;
- queries its own table, such as `(SELECT count(*) FROM hr.employees) < 5`;
- has a type or a collation of the source schema in its expression. PostgreSQL can add it to a comparison: for an enum column,
  `status = 'open'` has the type of `'open'`, and a comparison of a `varchar` column has the collation of that column.

Any other policy that reads only the columns of its own row is accepted. For a refused policy, do one of these, then remove its
`boundTo`, which changes no SQL:

- To keep the link to the source, write the schema of each listed object where the SQL leaves it out.
- To use the objects of the new schema, write the expressions for that schema.

**Warnings.** The declaration leaves out what a schema cannot express. `warnings` on the result names the indexes,
foreign keys, CHECK constraints, defaults of foreign key columns, enums and sequences left out. Some say that
a comparison with the declaration proposes to remove the object: declare it, or do not apply that change. `model`
still has the CHECK constraints, all the indexes and the temporal keys. The function prints nothing, and `warnings` is
absent when there is nothing to say.

`warnings` then names what a copy, a schema created from the declaration, lacks or has in another form, with one warning for
each fact of a table. The first ones cost a protection or data:

- row-level security and its policies, `FORCE ROW LEVEL SECURITY`, triggers and rules;
- `EXCLUDE` constraints; `DEFERRABLE`, `INCLUDE`, `WITHOUT OVERLAPS` and `NULLS NOT DISTINCT` on a primary key or on a UNIQUE
  constraint of one column;
- a primary key that the role of the connection cannot read whole, when `schema()` gives one to a column `id` or to foreign
  key columns;
- partitioning and inheritance; views, materialized views and foreign tables;
- a sequence that belongs to a column and that a copy does not create, an enum without labels, generated and identity columns.

The others are the order or the collation of an index, the collation of a column, storage parameters, `UNLOGGED`, a `NOT NULL`
that is `NOT VALID`, and comments.

`dbsp apply` leaves alone an identity that the file does not declare, except on a table with a directive such as `adopt`. See
[What a schema file cannot declare](/guide/schema-versioning#what-a-schema-file-cannot-declare).

The file of `dbsp introspect` declares row-level security and its policies, so the command does not say that a copy loses them.
It still warns about `FORCE ROW LEVEL SECURITY`, which the file cannot declare, and about a policy that `dbsp generate ddl` refuses.

These warnings are about the declaration. `model` has some of these facts, such as row-level security, and the DDL of a physical
model made from it creates them. Read the schema with a role that can read all the facts, such as the owner: the warnings do
not name a table on which the role has no privilege. They do not list grants, owners, functions, extended statistics, column storage and
compression, tablespaces and publications: compare with `pg_dump --schema-only` when they matter. They do not say that an index is
invalid: read `indisvalid` in `pg_index`.

**Names that do not come back.** With `snake_case`, `"userName"` becomes `userName`, which a query writes as `user_name`:
`warnings` names such a table or column. When the new name belongs to another column of the table, or to another table, view
or sequence of the PostgreSQL schema, also one left out with `exclude`, `getSchemaFromDb()` throws and names both. Read the
schema with an adapter whose `dbCasing` is `preserve` to use these names. `dbsp introspect` leaves out a sequence whose name
does not come back, with a warning, so it accepts two sequences whose names become one.

To choose the names, generate the file with `dbsp introspect` and change `as` and `inverse` in it, or `roles` for a foreign
key to its own table.

### Keeping the names of the adapter's `introspect()`

The model of `adapter.introspect()` keeps the database names of tables and columns, and has its own relation names:
`posts` on `users`, not `author_posts`, when `posts` has one foreign key to `users`. Pass it as `model` to use these names:

```typescript
// doctest: real-db-only — requires a live PostgreSQL connection
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { createOrm } from '@dbsp/core';
import { Pool } from 'pg';

const newsPool = new Pool({ connectionString: process.env.DATABASE_URL });
await newsPool.query('CREATE SCHEMA news');
await newsPool.query('CREATE TABLE news.users (id int PRIMARY KEY)');
await newsPool.query('CREATE TABLE news.posts (id int PRIMARY KEY, author_id int REFERENCES news.users)');
await newsPool.query('INSERT INTO news.users VALUES (1)');
await newsPool.query('INSERT INTO news.posts VALUES (10, 1)');

try {
  const newsAdapter = createPgAdapter(newsPool);
  const model = await newsAdapter.introspect({ schema: 'news' });
  const news = createOrm({ model, adapter: newsAdapter }).withSchema('news');

  expect(await news.select('users').include('posts').all()).toEqual([
    { id: 1, posts: [{ id: 10, author_id: 1 }] },
  ]);
} finally {
  await newsPool.query('DROP SCHEMA news CASCADE');
  await newsPool.end();
}
```

There, a relation takes the first of these names that no other relation of its table could also take:

| Direction | Short name | Longer name | Full name |
|-----------|------------|-------------|-----------|
| `belongsTo` | first column, without a final `_id` or `Id`, unless that is its whole name | all columns, then the referenced table | the same with the exact columns, then the referenced columns |
| `hasMany` | referencing table | all columns, then the referencing table | the same with the exact columns, then the referenced columns |

When a table references itself, the longer `belongsTo` names end with `parent` instead of the table name. In every name a dot becomes an underscore, because `include()` reads a dot as a path. A longer or full name that is a column of the table is not used. If all three names are taken, the relation is left out and the introspection result has a warning.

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

On each table, choose distinct declared relation names for foreign key aliases and inverses, self-reference roles, and many-to-many relations. The aliases and inverses of a table-level foreign key constraint claim names only when the constraint creates a navigable relation. `schema()` rejects empty names, names containing a dot, `*`, inherited `Object.prototype` names, and the ORM table helpers `truncate`, `vacuum`, `storageSize`, `exportCsv`, `importCsv`, `alterColumn`, and `indexes`. It also rejects a declared name that conflicts with a column, another relation name, or a qualified relation key. Many-to-many declarations use own keys. In a JavaScript object literal, `__proto__: value` sets the prototype, while `['__proto__']: value` defines an own key that `schema()` rejects. Use `roles` by itself on a self-referencing column foreign key. Table-level foreign key constraints cannot declare `roles`.

The table maps infer relations from string-keyed tables and columns in the schema type. Every possible type of the column must be a `ref()` declaring the same literal target, name, and cardinality. A literal `as` exposes `belongsTo`. An object `inverse` exposes `hasMany` for `many: true` and `hasOne` for `many: false`. Literal `parent` and `children` roles expose their direct relations. String inverses and derived names remain available at runtime and in the string APIs. The table maps hold no key for a table name that is not a relation name. When `posts` has an author and an editor foreign key to `users`, pass the canonical names such as `exists('author')` and `include('editor')` to select the intended relationship.

`schema()` checks `many` against the foreign key's actual cardinality before publishing a table map. Table constraints use own enumerable string table names and reject the object form. Use `many: false` for an FK such as `userId: ref('users', { unique: true, inverse: { name: 'profile', many: false } })` and `many: true` for a regular author FK.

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
