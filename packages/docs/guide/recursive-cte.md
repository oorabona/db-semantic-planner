---
title: Recursive CTEs
---

# How to Use Recursive CTEs

`orm.recursive()` lets you traverse hierarchical or graph-shaped data stored in a relational table using a single SQL `WITH RECURSIVE` query. Use it instead of application-side loops or multiple round-trips when working with tree structures, ancestor/descendant walks, or graph reachability.

## When

When you need to traverse hierarchical or graph-shaped data stored in a relational table:

- **Tree traversal** — org charts, category trees, folder structures (follow `parent_id` links)
- **Ancestor/descendant walks** — find all ancestors or descendants of a node at arbitrary depth
- **Graph reachability** — follow edges in an adjacency table until no new rows are found
- **Path accumulation** — collect a trail of visited nodes (combined with a depth column)

Use `orm.recursive()` instead of application-side loops or multiple round-trips.

## API

```typescript
// doctest: skip — API signature reference (TypeScript function signature, not executable code)
orm.recursive<TResult>(name: string, options: RecursiveOptions): RawCteQueryBuilder<TResult>
```

### `RecursiveOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `base` | `QueryBuilder` | required | Anchor query — the starting rows (e.g. root node) |
| `step` | `QueryBuilder` | required | Recursive step that reads `name` (the CTE) in `FROM` or through a join |
| `maxDepth` | `number` | none | Adds `<depthColumn> < maxDepth` to the step. The step must advance depth to bound the walk |
| `depthColumn` | `string` | `'depth'` | Column name used by the depth guard (only matters when `maxDepth` is set) |
| `unionAll` | `boolean` | `true` | `true` uses `UNION ALL` and keeps duplicates. `false` uses `UNION` and deduplicates complete rows |

### `RawCteQueryBuilder` fluent methods

| Method | Description |
|---|---|
| `.columns(entries)` | Select columns or expressions from the CTE in the outer query: a column name, an expression with `.as(alias)`, or a schema `ref()` |
| `.where(condition)` | Filter rows in the outer query; successive calls combine with AND |
| `.distinct()` | Keep one row per distinct outer projection |
| `.distinctOn(...columns)` | Keep the first outer row per key. Use `orderBy()` to choose which row to keep |
| `.groupBy(columns)` | Add CTE columns to the outer `GROUP BY` |
| `.orderBy(leaf, direction?)` | Order outer results (`'asc'` default) by a column name, an expression or an output-column position — chainable |
| `.limit(n)` | Limit outer result set |
| `.offset(n)` | Skip first N rows in outer result |
| `.all()` | Execute and return all rows as `TResult[]` |
| `.execute()` | Alias for `.all()` |
| `.dump()` | Return `{ sql, params, intent }` without executing (dry-run / observability) |
| `.buildIntent()` | Return the raw `CteQueryIntent` AST |

### Generated SQL shape

```sql
WITH RECURSIVE name AS (
  <base SELECT>
  UNION ALL          -- or UNION when unionAll: false
  <step SELECT>      -- with a depth predicate when maxDepth is set
)
SELECT [DISTINCT | DISTINCT ON (...)] name.* -- or projected columns
FROM name
[WHERE ...]
[GROUP BY ...]
[ORDER BY ...]
[LIMIT n OFFSET m]
```

## Examples

### 1. Find an employee's managers

Start at employee 3 and join each row to its manager. In this example the manager chain is acyclic. The seed has depth 0, and a manager is one level farther away.

```typescript
// doctest: real-db-only — follows manager links in PostgreSQL
import { createOrm, eq, exprRef, literal, op, ref, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const employeeDb = schema({
  employees: {
    id: { type: 'integer', primaryKey: true },
    name: 'string',
    managerId: { type: ref('employees'), nullable: true },
  },
} as const);
const walkPool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await walkPool.connect();
try {
  await client.query(`SET search_path TO pg_temp;
  CREATE TEMP TABLE employees (
    id integer PRIMARY KEY, name text NOT NULL, manager_id integer REFERENCES employees
  );
  INSERT INTO employees VALUES (1, 'Ada', NULL), (2, 'Bea', 1), (3, 'Cy', 2);`);
  const orm = createOrm({
    schema: employeeDb,
    adapter: createPgAdapter(client, { borrowedClient: true, dbCasing: 'snake_case' }),
  });

  const ancestors = await orm.recursive('ancestor_chain', {
    base: orm.select('employees').where(eq('id', 3))
      .columns(['id', 'name', 'managerId', literal(0).as('depth')]),
    step: orm.select('employees').join('ancestor_chain', {
      as: 'previous', on: eq('employees.id', exprRef('previous.managerId')),
    }).columns(['id', 'name', 'managerId', op('+', exprRef('previous.depth'), literal(1)).as('depth')]),
  }).columns(['id', 'name', 'depth']).orderBy('depth').all();

  const expected = [
    { id: 3, name: 'Cy', depth: 0 },
    { id: 2, name: 'Bea', depth: 1 },
    { id: 1, name: 'Ada', depth: 2 },
  ];
  if (JSON.stringify(ancestors) !== JSON.stringify(expected)) {
    throw new Error('Unexpected ancestor chain');
  }
  console.log(ancestors);
} finally {
  client.release();
  await walkPool.end();
}
```

### 2. Limit a category walk by depth

Start at the root and join to its children. The step increments `depth`, and `maxDepth: 1` lets the seed produce its immediate children. It stops those children from producing another level.

```typescript
// doctest: real-db-only — follows child links with a bound on PostgreSQL
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, exprRef, literal, op, ref, schema } from '@dbsp/core';
import { Pool } from 'pg';

const categoryDb = schema({
  categories: {
    id: { type: 'integer', primaryKey: true },
    name: 'string',
    parentId: { type: ref('categories'), nullable: true },
  },
} as const);
const walkPool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await walkPool.connect();
try {
  await client.query(`SET search_path TO pg_temp;
  CREATE TEMP TABLE categories (
    id integer PRIMARY KEY, name text NOT NULL, parent_id integer REFERENCES categories
  );
  INSERT INTO categories VALUES (1, 'Root', NULL), (2, 'Books', 1), (3, 'Maps', 1), (4, 'SQL', 2);`);
  const orm = createOrm({
    schema: categoryDb,
    adapter: createPgAdapter(client, { borrowedClient: true, dbCasing: 'snake_case' }),
  });

  const subtree = orm.recursive('subtree', {
    base: orm.select('categories').where(eq('id', 1))
      .columns(['id', 'name', literal(0).as('depth')]),
    step: orm.select('categories').join('subtree', {
      as: 'parent', on: eq('categories.parentId', exprRef('parent.id')),
    }).columns(['id', 'name', op('+', exprRef('parent.depth'), literal(1)).as('depth')]),
    maxDepth: 1,
  }).columns(['id', 'name', 'depth']).orderBy('depth').orderBy('id');

  const rows = await subtree.all();
  const expected = [
    { id: 1, name: 'Root', depth: 0 },
    { id: 2, name: 'Books', depth: 1 },
    { id: 3, name: 'Maps', depth: 1 },
  ];
  if (JSON.stringify(subtree.dump().params) !== '[1,1]' ||
      JSON.stringify(rows) !== JSON.stringify(expected)) {
    throw new Error('Unexpected bounded category walk');
  }
  console.log(rows);
} finally {
  client.release();
  await walkPool.end();
}
```

Generated SQL:

```sql
WITH RECURSIVE subtree AS (
  SELECT categories.id, categories.name, 0 AS depth
  FROM categories WHERE categories.id = $1
  UNION ALL
  SELECT categories.id, categories.name, parent.depth + 1 AS depth
  FROM categories JOIN subtree AS parent ON categories.parent_id = parent.id
  WHERE parent.depth < $2
)
SELECT subtree.id, subtree.name, subtree.depth
FROM subtree ORDER BY subtree.depth ASC, subtree.id ASC
```

The parameters are `[1, 1]`, the root ID followed by the depth bound.

When the step already has a `.where()` clause, the depth guard is AND-ed in:

```sql
-- step with existing WHERE + maxDepth:
SELECT chain.* FROM chain WHERE chain.name = $2 AND chain.depth < $3
```

### 3. Find nodes reachable through graph edges

The seed finds the nodes one edge from node 1. Each step follows an outgoing edge. The binding projects only node IDs, so `unionAll: false` visits each reachable ID once. This terminates even though nodes 2 and 4 form a cycle.

```typescript
// doctest: real-db-only — follows and deduplicates a cyclic graph in PostgreSQL
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, exprRef, schema } from '@dbsp/core';
import { Pool } from 'pg';

const graphDb = schema({
  edges: {
    id: { type: 'integer', primaryKey: true },
    fromId: 'integer',
    toId: 'integer',
  },
} as const);
const walkPool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await walkPool.connect();
try {
  await client.query(`SET search_path TO pg_temp;
  CREATE TEMP TABLE edges (
    id integer PRIMARY KEY, from_id integer NOT NULL, to_id integer NOT NULL
  );
  INSERT INTO edges VALUES (1, 1, 2), (2, 1, 3), (3, 2, 4), (4, 3, 4), (5, 4, 2);`);
  const orm = createOrm({
    schema: graphDb,
    adapter: createPgAdapter(client, { borrowedClient: true, dbCasing: 'snake_case' }),
  });

  const reachable = await orm.recursive('reachable', {
    base: orm.select('edges').where(eq('fromId', 1)).columns([exprRef('edges.toId').as('id')]),
    step: orm.select('edges').join('reachable', {
      as: 'previous', on: eq('edges.fromId', exprRef('previous.id')),
    }).columns([exprRef('edges.toId').as('id')]),
    unionAll: false,
  }).columns(['id']).orderBy('id').all();

  const expected = [{ id: 2 }, { id: 3 }, { id: 4 }];
  if (JSON.stringify(reachable) !== JSON.stringify(expected)) {
    throw new Error('Unexpected reachable nodes');
  }
  console.log(reachable);
} finally {
  client.release();
  await walkPool.end();
}
```

`UNION ALL` preserves multiple paths to the same node. `UNION` compares every projected column, so adding depth makes visits at different depths distinct.

### 4. Find callers through a call edge table

Start at a symbol and follow incoming edges in `calls(caller_id, callee_id)`. Each step reads `calls` and joins the current `walk` on the callee. The step projects the caller and increments its depth. `maxDepth: 3` allows up to three hops from the seed.

```typescript
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, exprRef, literal, op, schema } from '@dbsp/core';

const callGraph = schema({
  symbols: {
    id: { type: 'integer', primaryKey: true },
  },
  calls: {
    callerId: { type: 'integer', primaryKey: true },
    calleeId: { type: 'integer', primaryKey: true },
  },
} as const);
const orm = createOrm({
  schema: callGraph,
  adapter: createPgCompileOnlyAdapter({
    model: callGraph.model,
    dbCasing: 'snake_case',
  }),
});

const seed = 42;
const callers = orm
  .recursive('walk', {
    base: orm.select('symbols').where(eq('id', seed))
      .columns(['id', literal(0).as('depth')]),
    step: orm.select('calls')
      .join('walk', { on: eq('calls.calleeId', exprRef('walk.id')), as: 'walk' })
      .columns(['callerId', op('+', exprRef('walk.depth'), literal(1)).as('depth')]),
    maxDepth: 3,
    unionAll: false,
  })
  .columns(['id'])
  .distinct()
  .dump();

const expected = 'WITH RECURSIVE walk AS (SELECT symbols.id, 0 AS depth FROM symbols WHERE symbols.id = $1 ' +
  'UNION SELECT calls.caller_id, walk.depth + 1 AS depth FROM calls JOIN walk AS walk ON calls.callee_id = walk.id ' +
  'WHERE walk.depth < $2) SELECT DISTINCT walk.id FROM walk';
if (callers.sql !== expected ||
    JSON.stringify(callers.params) !== JSON.stringify([42, 3])) {
  throw new Error(`Unexpected caller walk: ${callers.sql} ${JSON.stringify(callers.params)}`);
}
```

Generated SQL (`$1 = 42`, `$2 = 3`):

```sql
WITH RECURSIVE walk AS (SELECT symbols.id, 0 AS depth FROM symbols WHERE symbols.id = $1
  UNION
  SELECT calls.caller_id, walk.depth + 1 AS depth
  FROM calls JOIN walk AS walk ON calls.callee_id = walk.id
  WHERE walk.depth < $2)
SELECT DISTINCT walk.id FROM walk
```

`UNION` deduplicates whole CTE rows. A symbol reached at two depths still has two different `(id, depth)` rows in the CTE. The outer `SELECT DISTINCT` returns that `id` once.

### 5. Pick one row per key or group the outer rows

This example emits the same starting `id` at each depth up to 3. Use `distinctOn()` to keep its deepest row, or `groupBy()` to return one group per `id`. You can include aggregate expressions in `.columns()` on a grouped query.

```typescript
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, exprRef, literal, op, schema } from '@dbsp/core';

const db = schema({
  nodes: { id: { type: 'integer', primaryKey: true } },
} as const);
const orm = createOrm({
  model: db.model,
  adapter: createPgCompileOnlyAdapter({ model: db.model }),
});

const walk = () => orm.recursive('walk', {
  base: orm.select('nodes').where(eq('id', 42)).columns(['id', literal(0).as('depth')]),
  step: orm.select('walk').columns(['id', op('+', exprRef('walk.depth'), literal(1)).as('depth')]),
  maxDepth: 3,
});

const deepest = walk()
  .columns(['id', 'depth'])
  .distinctOn('id')
  .orderBy('id')
  .orderBy('depth', 'desc')
  .dump();

const grouped = walk().columns(['id']).groupBy(['id']).dump();

const body = 'WITH RECURSIVE walk AS (SELECT nodes.id, 0 AS depth FROM nodes WHERE nodes.id = $1 ' +
  'UNION ALL SELECT walk.id, walk.depth + 1 AS depth FROM walk WHERE walk.depth < $2)';
const expectedDeepest = `${body} SELECT DISTINCT ON (id) walk.id, walk.depth FROM walk ORDER BY walk.id ASC, walk.depth DESC`;
const expectedGrouped = `${body} SELECT walk.id FROM walk GROUP BY walk.id`;
if (deepest.sql !== expectedDeepest || JSON.stringify(deepest.params) !== JSON.stringify([42, 3])) {
  throw new Error(`Unexpected DISTINCT ON query: ${deepest.sql} ${JSON.stringify(deepest.params)}`);
}
if (grouped.sql !== expectedGrouped || JSON.stringify(grouped.params) !== JSON.stringify([42, 3])) {
  throw new Error(`Unexpected GROUP BY query: ${grouped.sql} ${JSON.stringify(grouped.params)}`);
}
```

The two statements use parameters `[42, 3]`:

```sql
WITH RECURSIVE walk AS (SELECT nodes.id, 0 AS depth FROM nodes WHERE nodes.id = $1
  UNION ALL
  SELECT walk.id, walk.depth + 1 AS depth FROM walk WHERE walk.depth < $2)
SELECT DISTINCT ON (id) walk.id, walk.depth FROM walk ORDER BY walk.id ASC, walk.depth DESC
```

```sql
WITH RECURSIVE walk AS (SELECT nodes.id, 0 AS depth FROM nodes WHERE nodes.id = $1
  UNION ALL
  SELECT walk.id, walk.depth + 1 AS depth FROM walk WHERE walk.depth < $2)
SELECT walk.id FROM walk GROUP BY walk.id
```

### 6. Dry-run / observability with `.dump()`

Call `subtree.dump()` on the category traversal above to inspect its `sql`, `params` and `intent` before execution. The parameter array contains `[1, 1]`, and the SQL uses the joined range's `parent.depth` to apply the bound.

## Key Files

- `packages/core/src/dx/raw-cte-builder.ts` — `RawCteQueryBuilder` class and `RecursiveOptions` interface
- `packages/core/src/dx/orm-instance.ts` — `recursive()` method on the ORM instance
- `packages/core/src/dx/orm-instance-types.ts` — TypeScript signature and JSDoc for `recursive()`
- `packages/types/src/intent/cte-intent.ts` — `RawCteIntent` AST node
- `packages/adapter-pgsql/src/adapter-compiler-recursive.ts` — SQL compilation of `RawCteIntent` (`buildRawCte()`)
- `packages/adapter-pgsql/src/__tests__/raw-cte.test.ts` — Recursive CTE compilation tests

## Gotchas

- **The outer query reads only the CTE.** `.columns()` and `.orderBy()` refuse a `ColumnRef` (it names a model
  table, never the CTE) and `null`.
- **Deduplication and grouping happen in the outer query.** `.distinct()` compares every selected column. To
  deduplicate by `id` alone, use `.columns(['id']).distinct()`. These clauses run after the recursive walk and its
  depth guard, and before the outer limit and offset.
- **Use the CTE's output column names as keys.** `.distinctOn()` and `.groupBy()` take strings such as `'id'` or
  `'walk.id'`. A dot separates the CTE name from the column, so a label that itself contains a dot cannot be used
  as a key. When the CTE's output list cannot be inferred, use the SQL spelling, such as `'walk.caller_id'`
  under snake-case naming. Passing `''` as a key raises an error.
- **`DISTINCT ON` uses PostgreSQL's ordering rules.** Begin `orderBy()` with the key expressions, then add a tie-breaker
  such as depth. A bare key may resolve to an outer output alias of the same SQL name. Qualify the key to select the
  CTE column. If an alias also has the qualified spelling, use `orderBy(exprRef('walk.id'))` to order by the CTE column.
- **Repeated calls follow the ordinary select rules.** `.distinct()` is idempotent, `.groupBy()` appends keys, and
  `.distinctOn()` replaces its list. A non-empty `DISTINCT ON` list takes precedence over `.distinct()`. Calling
  `.distinctOn()` with no arguments clears that list and restores `DISTINCT` if it was set.
- **Default filters follow each body's issuer.** A subquery of the outer query, of the base or of the step that
  scans a table with a default filter gets that filter, in `where`, `columns()` and `orderBy()` alike. A body built by
  an ORM (`orm.select('users').max('id')`) keeps that ORM's policy; `subquery(table)` reads under the policy of the
  recursive query it sits in. Build the query from `orm.withoutDefaultFilters()` to read unfiltered. The CTE itself is
  never filtered: a name reads the CTE when a CTE of that name is in scope (see
  [Joins](./joins.md#names-under-a-cte-or-binding)).
- **The CTE cannot have the name of a table of the schema.** `recursive('nodes', …)` is refused when the schema declares
  a table `nodes`, whatever the CTE reads, with or without `orm.withSchema(…)`. The name that the table has in the
  database under `dbCasing` is refused too. Give the CTE another name.

- **The step must read the CTE.** It can use the CTE in `FROM` or join it from another source, as in the call edge example above.
- **`maxDepth` requires the base and step to project a depth column.** Start at an initial depth in the base and increment it in the step. The ORM adds `<depthColumn> < $N`. When the step reads the recursive binding in its FROM clause or a JOIN at the same query level, the predicate uses that range's alias. Otherwise the depth column is unqualified.
- **`depthColumn` defaults to `'depth'`** — if your depth column has a different name (e.g. `level`), pass `depthColumn: 'level'` or the generated WHERE will be wrong.
- **Step WHERE and `maxDepth` are combined with AND.** If the step query has its own `.where()`, the ORM adds the depth predicate to it and adjusts parameter numbering.
- **Parameter renumbering is automatic.** The base parameters come first, followed by step parameters, `maxDepth`
  if set, and any parameters from the outer query.
- **`UNION ALL` (default) keeps duplicate rows.** Use `unionAll: false` to deduplicate complete CTE rows during the
  walk. Use `.columns(['id']).distinct()` to return each reached id once when the CTE includes depth or other path data.
- **No adapter = runtime error.** Calling `.dump()` or `.all()` on a builder constructed without an adapter throws `InvalidOperationError`. Always obtain the builder via `orm.recursive()` (which has an adapter bound), not via `createRawCteBuilder()` directly unless you pass an adapter explicitly.
- **A declared read type is applied when base and step establish compatible output at the same position.** A direct relay of a default `bigint` or exact `decimal` column keeps its `bigint` or exact-string read type when both branches agree. An explicit `js` mode follows the same rule. A computed branch does not inherit the other branch's declaration merely because its output has the same name; PostgreSQL resolves the SQL type, and the output is read with the default of that type. To read it otherwise, set the option on the base query's expression, such as `.as('total', { js: 'number' })`: it governs the rows of the step too. Give a computed output an explicit alias before referring to it from another local query. An expanded physical star keeps the server's actual column positions, including fields outside the model. Recursive relation includes protect declared exact numeric values as text inside their JSON payload before hydration.
- **Schema scope and naming must match.** Use the same `withSchema('tenant_123')` scope for the `recursive()` call and its base and step builders. PostgreSQL adapters used by those builders must also agree on `dbCasing`. In that scope, declared tables are qualified as `tenant_123.table` and the recursive CTE's name stays unqualified.

## Recursive relation includes

For a walk correlated to each row of an ordinary select, use `.include('children', { recursive: true, direction: 'descendants' })` or the ancestors direction on a parent relation. This is a single statement: a per-row `WITH RECURSIVE` walk aggregates into `<relation>_json`, ordered by depth, the declared referenced node key and primary key, with an empty JSON-array fallback. It tracks non-null visited keys (including the source when non-null), uses the same FK at each step and preserves the number of root rows.

The correlated include walk runs one recursive step per level per parent row. An index on the self-referencing foreign key is required for efficient recursive steps.

Core hydrates the flat SQL list into a nested descendants tree or ancestors chain. `flat: true` keeps the depth-bearing list under the requested include name; `omitSelf: true` removes the depth-zero source; `includeDepth: true` exposes depth in nested nodes. ORM defaults include self and omit depth. The default bound is 100 levels, or the recursive relation metadata bound when present. Schema recursive pseudo-columns such as `managementChain.*` return an omitted-self flat list with depth under `managementChain`, bounded by their recursive metadata (10 in the hierarchy example).

See [Recursive Includes](./includes#recursive-includes-hierarchies) for shapes and explicitly refused options. These correlated includes differ from the standalone `orm.recursive()` API described above, whose base and step queries are authored explicitly.

Recursive include options default to `flat: false`, `omitSelf: false`, and `includeDepth: false`. NQL hierarchy pseudo-columns explicitly request flat output with self omitted. Planning refuses `maxDepth` outside 1–2147483647, an empty `select` fields list, recursion on a non-self-reference, and `direction` contradicting the relation's recursive metadata or cardinality.
