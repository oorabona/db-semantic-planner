---
title: Relations & Includes
---

# Relations and Includes

Includes load related records in a single round trip. You declare which relations to load, and the adapter chooses how to read them.

---

## Simple Include

```typescript
const usersWithPosts = await orm.select('users').include('posts').dump();
// [{ id: 1, name: 'Alice', posts: [{ id: 1, title: '...' }, ...] }]
```

### Relation names

An include names a relation of the table by its exact name: the `as`, `inverse` or role name of your schema's `ref()` declaration, or the name `schema()` derives without one. The same rule applies to `exists()`, `some()`, a dotted condition such as `author.name`, a relation `.join()` and NQL. A target table name selects no relation, even when a single relation goes to that table, unless you declare a relation under that name.

With `posts.userId: ref('users')` and no other option, the relations are `user` on `posts` and `user_posts` on `users`:

```typescript
const db = schema({
  users: { id: { type: 'integer', primaryKey: true } },
  posts: { id: { type: 'integer', primaryKey: true }, userId: ref('users') },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

orm.select('users').include('user_posts').dump();
// A join on a table names the table, with its own condition:
orm.select('users').join('posts', { as: 'p', on: eq('users.id', exprRef('p.userId')) }).dump();
```

`include('posts')` is refused at `plan()`, before SQL, and the message gives the relation of the table, with the table and the foreign key column it reads:

> `include('posts'): 'posts' is not a relation of table 'users'. Its only relation is 'user_posts' (posts.userId).`

When the table has several relations, the message lists them all.

Declare the name you want to write to make it a relation:

```typescript
const db = schema({
  users: { id: { type: 'integer', primaryKey: true } },
  posts: { id: { type: 'integer', primaryKey: true }, userId: ref('users', { inverse: 'posts' }) },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

orm.select('users').include('posts').dump();
```

The refusal is a `RelationNotFoundError` (`DBSP_E004`) with the fields `table`, `requested` and `available`. NQL reports the same sentence for `some()`, `none()` and `every()` as one of its compilation errors. When several relations go to the table you wrote, it lists them. Compilation follows [Authored intent and execution authority](./observability.md#authored-intent-and-execution-authority).

---

## Nested Includes (Dot Notation)

Chain as many levels as needed using dot notation:

```typescript
// Two levels deep
const usersWithComments = await orm.select('users').include('posts.comments').dump();
// usersWithComments[0].posts[0].comments — Comment[]

// Three levels deep
const usersWithAuthors = await orm.select('users').include('posts.comments.author').dump();
```

---

## Multiple Includes

Call `.include()` multiple times on the same builder:

```typescript
const users = await orm.select('users')
  .include('posts')
  .include('profile')
  .include('posts.comments')
  .dump();
```

Each call is independent. Nested paths (like `posts.comments`) automatically trigger the parent include as well.

---

## Include with Options

An include `where` is accepted only when the include compiles as a join, and it is added to the root `WHERE`. Other strategies refuse it at `plan()` with a `NotYetSupportedError` naming #892 (`include where in a json_agg include at include[0](posts) is not supported yet (#892).`). The names it reads are in [Names in an include `where`](#names-in-an-include-where). A hand-written `{ kind: 'expression', expr }` intent reads the table name of this include as this include before any alias, unless it has an `operator` or has or inherits `qualifierScope: 'visible'`. Unqualified `exprRef()` targets the include range; unqualified `outerRef()` targets its immediate source range, and qualified outer references search ancestor scopes nearest first. Relation predicates (`exists`, `notExists`, `some`, `every`, `none`) anywhere inside it, including nested query bodies, are also refused with a `NotYetSupportedError` naming #892 (`relation predicate exists() in an include where at include[0](posts) is not supported yet (#892).`). An `existsSubquery()`, `notExistsSubquery()`, IN or scalar-comparison body inside it whose `WHERE` holds an `outerRef()` throws a `NotYetSupportedError` naming #1079.

### Names in an include `where`

A column without a qualifier reads the include. `file.path`, as a field or in `exprRef()`, names in this order:

1. the root or a manual join whose alias is `file`;
2. this include, when `file` is its key;
3. the `file` relation joined from the same parent, then from each enclosing level;
4. the only other include that joins a `file` relation;
5. the one range that reads the table or the CTE `file`.

When a joined table is itself called `file`, under another alias, steps 3 and 4 give way to step 5.

Otherwise, when several other includes join `file`, the name is refused and the message lists their paths: write the path of one,
`uses.file.path`. A qualifier that names nothing is refused (`WHERE qualifier 'nope' is not visible in this query.`).
A column of a CTE or a batch is checked against what that source returns, not against the table of the same name.

A typed path, `orm.tables.uses.file.path`, names the `file` joined from the table `uses`: on the line from the root to
this include first, else the only one of the query, else the one that `.join()` joins. It never names the root, and is
refused when several branches or none join it. So under `orm.select('department').include('head', …)`, where `head` is
the one-to-one inverse of `employees.department`, `eq(orm.tables.employees.department.name, 'x')` is refused: write
`eq('department.name', 'x')` to filter the root.

Pass an options object as the second argument to filter or project the include:

```typescript
// Keep posts by Alice
const postsFiltered = await orm.select('posts')
  .include('author', { join: 'inner', where: eq('name', 'Alice') })
  .dump();

// Select specific columns on the relation
const usersSelected = await orm.select('users')
  .include('posts', {
    select: { type: 'fields', fields: ['id', 'title'] },
  })
  .dump();

// `via` names the relation; the rows come under its name, `author`
const posts = await orm.select('posts')
  .include('users', { via: 'author' })
  .dump();
```

Include `select` support by strategy:

| Strategy | Supported select forms |
|----------|------------------------|
| `json_agg` | `fields` (including an empty list) and `all`; other forms, including `expressions` and `aggregate`, are refused |
| `join` | To-one only: omitted `select`, `all`, or explicit fields; fields `['*']` are refused |
| `cte` | Recursive includes only: fields and all |
| `lateral` | All columns only: omitted select, `all`, or fields `['*']` |

A to-one join include with omitted `select` or `select: { type: 'all' }` returns every target column, enumerated with `"relation.column"` transport labels and declared public keys. Explicit field selection returns exactly those fields, with no unrequested primary key. A private presence marker distinguishes an existing row of null values from a missing row; hydration removes it. `hasMany` join includes are refused at planning and compilation, including join hints and defaults. Use `.join()`, NQL `| flat`, or a `json_agg` include instead.

A `belongsToMany` include of the query is refused in every strategy, including explicit strategies, hints and defaults. For a `tags` include, `plan()` throws:

> `many-to-many traversal 'posts.tags' in an include is not supported yet (#787).` It is a `NotYetSupportedError` whose `issue` is `787`.

The provisional refusal applies to the query's includes (any strategy, NQL relation columns and `| flat`), relation `.join()`, relation predicates and the includes of a relation predicate (`exists(..., { include })`).

To-one join includes accept omitted `select`, `select: { type: 'all' }`, or `select: { type: 'fields', fields: [...] }` with plain column names and no `'*'`.
A non-recursive include refuses `cte`, whether a relation hint or `defaultIncludeStrategy` selects it: only a recursive include reads its relation through a CTE.

A nested include of a `hasMany` relation refuses `lateral` in the same way, at any depth: a lateral join gives flat rows, not the list that nested output needs. Flat output can use `lateral`, since it wants one row per related row; the SQLite adapter takes it there only with a per-parent limit, or below an include that already uses `lateral`.

### Include Options Reference

| Option | Type | Description |
|--------|------|-------------|
| `join` | `'inner' \| 'left'` | Join type |
| `limit` | `number` | Non-negative safe integer per-parent limit; supported by `json_agg` and LATERAL, refused by JOIN and CTE |
| `orderBy` | `readonly IncludeOrderByIntent[]` | Field-only total ordering: `json_agg` with or without limit, LATERAL with limit; JOIN and CTE refuse |
| `where` | `WhereIntent` | Added to the root WHERE; join includes only |
| `select` | `SelectSpec` | Related-table projection; see supported forms below |
| `via` | `string` | The declared relation to load, in place of the include name |
| `recursive` | `boolean` | Enable recursive CTE traversal (trees/hierarchies) |
| `direction` | `'ancestors' \| 'descendants'` | Traversal direction — required when `recursive: true` |
| `flat` | `boolean` | Return a flat array with a depth field instead of a tree |
| `omitSelf` | `boolean` | Exclude the source node (default: false) |
| `includeDepth` | `boolean` | Expose depth (default: false; always true for flat output) |
| `maxDepth` | `number` | Maximum recursion depth (default: 100) |

---

## Recursive Includes (Hierarchies)

For self-referential tables (categories, org charts, threaded comments), use the `recursive` option. The planner generates a PostgreSQL `WITH RECURSIVE` CTE automatically.

```typescript
// Ancestors: walk up the tree from node id=5
const ancestors = await orm.select('categories')
  .where(eq('id', 5))
  .include('parent', { recursive: true, direction: 'ancestors' })
  .dump();

// Descendants: walk down the tree from root id=1, flat output
const descendants = await orm.select('categories')
  .where(eq('id', 1))
  .include('children', {
    recursive: true,
    direction: 'descendants',
    flat: true,
    maxDepth: 10,
  })
  .dump();
```

Recursive includes compile to one correlated `WITH RECURSIVE` JSON aggregate per parent. The walk uses the relation's declared referenced key, not an assumed `id`; missing or composite referenced keys are refused. Nullable traversal keys never match or enter the visited array. Each step tracks visited IDs to terminate cycles and stops at `maxDepth`. Aggregation orders by depth, node key and primary key, and falls back to `[]`. No root JOIN multiplies rows.

The correlated include walk runs one recursive step per level per parent row. An index on the self-referencing foreign key is required for efficient recursive steps.

Use `.all()` to obtain hydrated results; `.dump()` shows SQL and parameters. By default, `omitSelf: false` includes the source as depth 0. Nested descendants attach an array under the requested relation at every node (leaves have `children: []`); nested ancestors attach a single object, ending in `parent: null`. Set `omitSelf: true` to start at the immediate children or parent, depth 1.

For a chain `1 → 2 → 3`, querying node 1 with `include('children', { recursive: true, direction: 'descendants', omitSelf: true })` yields:

```json
[{ "id": 1, "parentId": null, "children": [
  { "id": 2, "parentId": 1, "children": [
    { "id": 3, "parentId": 2, "children": [] }
  ] }
] }]
```

`flat: true` returns an ordered array with `depth` and keeps the requested include name as the property. `includeDepth: true` also exposes depth in nested output. Selecting fields preserves that projection; hydration uses internal key columns to nest the list and removes unselected keys afterwards.

Recursive includes support `via`, field/all `select`, `direction`, `flat`, `omitSelf`, `includeDepth` and positive integer `maxDepth`. They refuse `where`, `join`, nested `include`, and expression projections with messages naming the option. At the intent layer, `foreignKey`, `track.path`, custom `track.depth.as`, `limit` and `orderBy` are also refused. A non-recursive include refuses `cte`, whether a relation hint or `defaultIncludeStrategy` selects it: only a recursive include reads its relation through a CTE.

For schema setup with self-referential `ref()` and `roles`, see [Getting Started](./getting-started).

---

## Conditions on a Hierarchy

A condition on the `ancestors` or `descendants` role of a self-reference reads every level, in every place that accepts a relation condition: `exists()`, `notExists()`, `some()`, `every()`, `none()`, a dotted column, and the same conditions in NQL, `UPDATE` and `DELETE`.

```typescript
import { createOrm, eq, exists, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  employees: {
    id: { type: 'integer', primaryKey: true },
    name: 'text',
    managerId: ref('employees', {
      nullable: true,
      roles: {
        parent: 'manager',
        children: 'reports',
        ancestors: 'allManagers',
        descendants: 'allReports',
      },
    }),
  },
} as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

// Everyone who has Carol below them, at any level
orm.select('employees').where(exists('allReports', { where: eq('name', 'Carol') })).dump();
```

With Ada (1) managing Bob (2), and Bob managing Carol (3):

| Condition | Rows |
|-----------|------|
| `exists('allReports', { where: eq('name', 'Carol') })` | Ada, Bob |
| `exists('reports', { where: eq('name', 'Carol') })` | Bob |
| `exists('allManagers', { where: eq('name', 'Ada') })` | Bob, Carol |
| `exists('manager', { where: eq('name', 'Ada') })` | Bob |

- **No bound.** `maxDepth` bounds a recursive include, not a condition: a condition reads the whole hierarchy. The `{ recursive: … }` option of `exists()` and `notExists()` is refused, and so is a depth written in an NQL condition (`allReports[3].name = 'Carol'`). For one level, name the direct role (`reports`, `manager`).
- **Cycles.** The query ends on a cycle, and no row is its own ancestor or descendant.
- **Default filters**, where the query applies them, apply at every level: a row they reject also hides the rows that are only reached through it. The `where` of a direct `UPDATE` or `DELETE` applies none, so it reaches those rows; see [EXISTS bodies](./exists-vs-exists-subquery.md).
- **NULL keys.** A row whose referenced key is NULL is not reached.
- **A column named like a role.** When a table has a column called `ancestors` or `descendants`, name the role yourself (`roles: { …, ancestors: 'allManagers' }`), so that each name says which one is read.
- **Changing values.** PostgreSQL promises no number of evaluations for a `WHERE` condition, so a condition whose value changes between evaluations, such as one calling `random()`, has no promised answer.
- **Key types.** The recursive query needs a referenced key that PostgreSQL can hash. With a `varbit` key, PostgreSQL refuses it: `could not implement recursive UNION`. `exists('allReports')` without a condition still works.

### Which query is written

The plan names the form in one more `filter-strategy` decision per recursive role; for an NQL query with bindings, it covers the final query only. It depends on the condition and on the default filter of the tables it reads, so a filter that calls a function gives `recursive-per-row` for a condition that would otherwise get `recursive-set`:

| Choice | When | Query |
|--------|------|-------|
| `one-level` | Nothing is tested on the reached row: `exists('allReports')` | A plain `EXISTS` on the first level |
| `recursive-set` | The condition compares columns of the reached row, or of rows related to it, with values or with each other | One recursive query from the rows that match, shared by all starting rows |
| `recursive-per-row` | Every other condition: it reads a row outside it (`outerRef()`), or holds a function call, a cast, an operator written with `op()`, a value read inside JSON, raw SQL, a subquery, a joined relation, or a range built from two bounds | One recursive query from each starting row |

Which one is faster depends on how many rows match and how many are tested. Measured on PostgreSQL 18.7 with a tree of 10,000 rows and 8 children per parent, on a busy machine (best of three runs, so compare the figures with each other):

| Case | `recursive-set` | `recursive-per-row` |
|------|-----------------|---------------------|
| Every row tested, one leaf matches | 6 ms | 403 ms |
| The same, without an index on the parent column | 4 ms | 8.6 s |
| Every row tested, half the rows match | 47 ms | 220 ms |
| One row tested, half the rows match | 41 ms | 4 ms |

A deep chain costs more than a tree: on a chain of 5,000 rows with every row tested, one matching leaf took 76 ms with `recursive-set` and 30 s with `recursive-per-row` (a single run), and half the rows matching took 9 s with `recursive-set`. Index the self-referencing foreign key, and narrow the starting rows with another condition when you can.

### Grouped queries

A condition evaluated for a whole group, in `HAVING` or in the `SELECT` or `ORDER BY` of a grouped query, reads columns of the starting row, and the group must determine each of them:

- going down (`allReports`), the referenced key;
- going up (`allManagers`), the referenced key and the link column;
- any other column the condition itself reads with `outerRef()`.

Group by these columns. Grouping by the primary key of a table covers every column of that table, but not those of a CTE or of a joined table. Otherwise PostgreSQL refuses the query: `subquery uses ungrouped column … from outer query`. A condition inside the argument or the `FILTER` of an aggregate is evaluated for each input row, so this rule does not apply to it.

For a computation over the matching rows only, put the condition in `where`; this changes what an aggregate counts. For the first level only, use the direct role, such as `exists('manager')`; a row that is its own parent then matches itself.

### Concurrent changes

An `UPDATE` or `DELETE` walks the hierarchy of its snapshot, taken when the statement begins under `READ COMMITTED`, and at the first query of the transaction under the two stricter levels. What happens when another transaction commits a change of the hierarchy while the statement runs:

| Isolation level | It changed a row in between | It changed the row being written |
|-----------------|-----------------------------|----------------------------------|
| `READ COMMITTED` | Not seen | PostgreSQL tests the condition again with the new version of that row and the old version of the others; the `recursive-per-row` form can write the row although it no longer matches |
| `REPEATABLE READ` | Not seen | SQLSTATE `40001` |
| `SERIALIZABLE` | Not seen, or `40001` when PostgreSQL detects a possible conflict between the two transactions | SQLSTATE `40001` |

After a `40001`, from a statement or from the `COMMIT`, run the whole transaction again. Rows given by `RETURNING` before a failed `COMMIT` were not written.

To act on the latest hierarchy and keep it unchanged until the transaction ends, run `LOCK TABLE … IN SHARE ROW EXCLUSIVE MODE` as the first statement of the transaction, on the table that holds the hierarchy, which may not be the table written. The role needs more than `SELECT` on that table, such as `UPDATE` or `DELETE`.

---

<a id="how-the-planner-chooses-a-strategy"></a>

## How PostgreSQL Chooses a Strategy

Nested includes keep their parent's resolved strategy; mixed strategies and includes nested under a CTE are refused (#894).

PostgreSQL picks the SQL strategy from the requested shape by default:

| Strategy | When used | Notes |
|----------|-----------|-------|
| `json_agg` | Nested non-recursive to-one and `hasMany` includes, when supported | JSON subquery aggregation |
| `lateral` | Flat includes with a direct or nested per-parent `limit`, when supported | Uses `LATERAL` join for per-row subqueries |
| `join` | Flat includes without limits, or nested output without JSON aggregation support | SQL JOIN |

Inspect the chosen strategy at any time with `dump()`:

```typescript
const dump = orm.select('users').include('posts').dump();
const include = dump.plan?.decisions.find((decision) => decision.type === 'include-strategy');
console.log(include?.choice); // json_agg
```

If the planner emits a performance warning (e.g., potential N+1), it appears in `dump.plan?.warnings`.

`defaultIncludeStrategy` applies only to non-recursive includes. Recursive includes always use `cte`; a recursive relation hint must be `auto` or `cte`. A non-recursive include refuses `cte` when it is the strategy selected, from a relation hint or a default (an explicit `join` is selected first), except that an include node marked flat (`strategy: 'flat'` on that node; NQL `| flat` marks every node) refuses a `cte` hint and does not apply a `cte` default. An NQL include read from a bound source (`p | select *, author.posts.*`) is the exception: each of its relation steps is planned as `json_agg`, whatever the hint. For every other non-recursive include, explicit `include.join` takes precedence, then the relation `includeStrategy` hint, then an applicable `defaultIncludeStrategy`, then shape selection; explicit join conflicts with concrete hints other than `join` (`json_agg`, `lateral`, `cte`) and is refused, while a plan-level default only fills the gap.

Include options are honoured or refused at every depth. Limits must be non-negative
safe integers. `json_agg` honours field-only `orderBy` with or without a limit;
its array follows that order, with primary-key tie-breakers last. Ordered includes
require keys that say which row comes first: a primary key, or an `orderBy` that holds a
`unique` column that is not nullable, or every key column of a UNIQUE constraint or
unique index. The key columns are not nullable, unless the constraint or index is
`NULLS NOT DISTINCT`; the constraint is not deferrable; the index is
on plain columns and without a `where`, and the model does not mark it as not valid or not
ready (a schema rebuilt from its definition has no such mark). A constraint over several columns counts in
a schema that declares it or that `getSchemaFromDb()` read, not in the model that
`adapter.introspect()` returns. The check reads the schema, not the rows. Two rows
can still be equal in the order when a table inherits from the target (`INHERITS`),
when a primary key or a constraint on one column is deferrable, when a `NOT NULL`
is `NOT VALID`, or when an index compares its columns in another way than the
order. JSON aggregation limits ordered rows per parent
before aggregation, independently at each nested depth. Omitted null placement uses PostgreSQL defaults
(ASC: NULLS LAST; DESC: NULLS FIRST); explicit `first`/`last` is preserved.
Lateral limits order rows inside the subquery before limiting each parent;
lateral `orderBy` without a limit is refused because flat row order is not
observable without root ordering. Join refuses `orderBy` and `limit`; remove an
explicit join or use `json_agg`, or `lateral` with flat output, for per-parent
limits. Recursive CTE includes refuse `limit` and `orderBy`, including nested includes.
Include ordering accepts fields only; runtime expressions are refused with the
include path and option. `json_agg` builds wide field projections and child
properties independently in chunks of at most 50 key/value pairs joined with
`||`. Lateral include `select` must select all columns (omitted, `all`, or fields
`['*']`); partial projections are refused with the include path. NQL relation
selections are root relation columns, so `users | select id, posts.title | flat`
and `users | select id, posts.title | limit posts 5` retain their behaviour.

Compilation follows [Authored intent and execution authority](./observability.md#authored-intent-and-execution-authority). Include options are validated during planning. Include `select` forms are checked against the resolved strategy:
`json_agg` accepts fields or all columns, `lateral` accepts only all columns, `join` accepts all columns or plain fields for to-one relations,
and `cte` serves recursive includes only. Mixed wildcard lists such as `['*', 'id']`
are refused for every strategy; `['*']` is the all-columns form. Both `json_agg`
and `lateral` limit rows per parent. Refusals identify the full nested include path.

## Include payload keys

Each modeled include column uses its explicit alias, or its declared model name when no alias is supplied. `dbCasing` affects SQL references, while known columns keep their public keys and read conversions. A local CTE that relays a physical `SELECT *` also exposes columns absent from the model: a nested `author.*` include keeps their PostgreSQL JSON keys and values, and `author.* | flat` keeps every returned position under `author.<server name>` with the driver's value. Fluent API inference declares only modeled columns; `orm.nql<T>` uses the caller's type. PostgreSQL JSON represents an undeclared bigint as a JSON number and an undeclared timestamp as text; use an explicit modeled selection when their read conversion matters.

### Values of included columns

A declared column of an included row has the value that selecting the same column directly returns, at every depth, with `json_agg`, `lateral`, `join` and recursive includes. With the default parsers of the driver:

| Column | Value in an included row |
|---|---|
| `date`, `timestamp` | `Date`; `Infinity` or `-Infinity` for an infinite one |
| `bigint`, `decimal` | The type its `js` option asks for, or its default (`bigint`, exact text) |
| `bytea` | `Buffer` |
| `bigint[]` | An array with a `bigint` for each element |
| `numeric[]` | An array with the exact text of each element |
| Other arrays, `interval`, `point` and other types | What the parser of the connection returns |

`include()` and the NQL relation selections, the outputs of an included named query (`sum`, `count`, `max`), and every method that returns included rows follow this rule. [Lists after a `bind`](#lists-after-a-bind) have their own rule. `stream()` gives the read values in the transport field.

Rows that travel as JSON (`json_agg` and recursive includes) keep the value that JSON holds in two cases:

- A column declared `string`, `text`, `uuid`, `integer`, `boolean`, `json` or `jsonb` travels as plain JSON, unless its `dbType` names a type of another kind. `varchar` and `text` are of one kind, and `json` without a `dbType` is a `jsonb` column. A parser that your pool replaces for one of these types applies to a direct select and not to an included row. Declare the real type of the column in `dbType` when it differs, for example `{ type: 'json', dbType: 'json' }` for a native `json` column.
- A column that the schema does not declare, when the include takes every column (`sales.*`) of a named query over `select *`. Name the column in the include, as in `sales.extra`, to read it like a selected one.

In that same form, PostgreSQL turns the whole row into `jsonb`, declared columns included, so it refuses a native `json` document that holds `\u0000`. Name the columns in the include, or use `sales.* | flat`.

#### Lists after a `bind`

In NQL, a column of a to-many relation or of a hierarchy selected from a binding is a list:

```nql
shops | select id | bind s
s | select id, sales.amount as amounts
```

PostgreSQL sends this list as JSON. dbsp reads each value as a direct select of `sales.amount` returns it: a `bigint`, the exact text of a `decimal`, a `Date`. The `js` option of the column applies. This holds when the list is selected by its name, by `*`, under another name, through other bindings and `with` queries, and through a to-one relation of a binding, when the table of the relation is a binding that holds the list (`q | select id, shop.amounts`). It also holds in a `union all` whose branches all have a list of the same type at that position; when their `js` options differ, the values are read as if none had this option, as for plain columns.

The list is a `json` value. PostgreSQL cannot compare such values, so it refuses `distinct`, `union`, `intersect` and `except` on a list that a binding holds. A select that builds the list can itself be `distinct`: the list is then `jsonb`, and PostgreSQL can compare it there and after a `bind`. `jsonb` writes numbers in its own form, so the `-0` of a `double precision` becomes `0`, and it refuses a native `json` document that holds `\u0000`.

In these cases dbsp does not know the column of the list, and the parser of the connection for JSON reads it, as for any JSON output. The default one is `JSON.parse()`: it can round, without an error, an integer beyond `Number.MAX_SAFE_INTEGER` or a number with more digits than a double holds, and a date is text:

- a list inside an expression, such as `coalesce()` or `case`;
- a `union all`, or another set operation, where another branch has `null`, a list of another type or an ordinary column at that position;
- a list read by a scalar subquery;
- a list that is built from the rows of a binding or a `with` query named like the table of the relation, also when each value is itself a list;
- a list that such a binding holds, read with `flat`.

The `js` option of the column does not change these values, and NQL has no such option on an output. Select the list itself, in its own output, to get its exact values.

Inside a list, some values differ from a direct select even when dbsp knows the column:

- PostgreSQL writes the dates of a JSON value in the ISO style. A session with another `DateStyle` changes a direct select and not a list.
- A composite value is an object with its fields.
- An array of an enum is an array and not text, and an array loses its lower bounds.
- A type that dbsp does not know keeps its JSON form: a type of an extension, or an array of `bit`, `xml`, `name` or a range, which is an array here and text in a direct select. So does a domain, unless its column is declared `bigint`, `decimal` or `date`: each value is then read as that type, whatever type the domain is over. An array of a domain, and a domain over an array, always keep their JSON form.
- A parser that your connection replaces for a type that JSON keeps, such as `text` or `integer`, does not apply.

A binding that holds such a list cannot be read after a write of the same program: the compiler refuses it. Build the list after the write.

SQL reads the list as JSON: a function in the query, or a write that stores the list, gets the JSON that PostgreSQL built, with every digit. `dbsp repl` also shows that JSON.

A non-recursive include returns its rows under the name of its relation at every depth: `include('posts', { include: [{ relation: 'comments' }] })` returns `posts[].comments`, and `include('users', { via: 'author' })` returns `author`. A recursive include keeps the written name, also with `via`.

NQL's unaliased `relation.column` label is a default flat label, not an explicit alias. Flat SQL keeps that label; nested JSON uses the column's declared name. An explicit `as` supplies the public column key.

PostgreSQL supplies the labels of unnamed root expressions and expanded stars. If a returned root key would be overwritten by a nested include, hydration refuses the row before changing it, including when a JSON include precedes a join include. Give the root expression a distinct alias or select the root fields explicitly. Exact duplicate aggregate requests emit one SQL target. Each hydration pass stages its conversions and child reads before changing a row.

Compilation resolves statically known include keys before generating SQL. Exact duplicate source/key requests deduplicate; two different owners of one public key fail with the payload path and key. Terminals that hydrate includes check server-named root expressions and expanded stars against include keys before changing a row. A pure physical-star local include preserves the server's full row; it refuses a returned row when a physical field and a requested child or alias claim the same public key. A wildcard JSON include over a mixed star and another target, multiple open ranges, or an unnamed expression refuses because its keys cannot be enumerated safely. Alias the expression or select an explicit closed column list.

Scalar expression projections retain join include payloads. Expression projections containing a call in `NQL_SELECT_AGGREGATE_FUNCTIONS`, including nested calls, are aggregation. Join includes are refused when aggregation, `groupBy` or `DISTINCT` would drop their data; use `.join()` for relational columns, grouping or ordering.

A repeated non-self-referential relation edge is refused at `plan()`. Finite self-referential paths such as `parent.parent` plan; unbounded traversal uses a recursive include.

Recursive includes cannot be nested under any include or contain nested includes. Grouped or aggregated roots, plain DISTINCT, set operations and row locks are refused by name. Traversed-node `defaultFilters` apply in the anchor and recursive step: filtered nodes and their subtrees are excluded. Junction-table filters remain refused until #787. Cycle protection uses a visited-key array, without a CYCLE clause. The maximum depth defaults to 100 or the recursive relation metadata.

A stored column with the requested include name conflicts at the root or at any node (`conflicting public key`). Use another public name with `via`, for example `.include('tree', { via: 'children', recursive: true, direction: 'descendants' })`.

Recursive include options default to `flat: false`, `omitSelf: false`, and `includeDepth: false`. NQL hierarchy pseudo-columns explicitly request flat output with self omitted. Planning refuses `maxDepth` outside 1–2147483647, an empty `select` fields list, recursion on a non-self-reference, and `direction` contradicting the relation's recursive metadata or cardinality.
