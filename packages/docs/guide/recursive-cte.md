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
| `maxDepth` | `number` | none | Guard against infinite loops — injects `WHERE <depthColumn> < maxDepth` into the step |
| `depthColumn` | `string` | `'depth'` | Column name used by the depth guard (only matters when `maxDepth` is set) |
| `unionAll` | `boolean` | `true` | `true` = `UNION ALL` (keeps duplicates, faster); `false` = `UNION` (deduplicates) |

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

### 1. Org hierarchy — find all ancestors of an employee

Suppose an `employees` table with a `manager_id` self-reference:

```typescript
// Standalone example: define the schema and compile-only ORM used below.
import { createOrm, eq, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const employeeDb = schema({
  employees: {
    id: { type: 'integer', primaryKey: true },
    name: 'string',
    managerId: { type: ref('employees'), nullable: true },
  },
} as const);
const orm = createOrm({
  schema: employeeDb,
  adapter: createPgCompileOnlyAdapter({
    model: employeeDb.model,
    dbCasing: 'snake_case',
  }),
});

const employeeId = 1;

type Employee = { id: number; name: string; managerId: number | null };

const ancestors = await orm
  .recursive<Employee>('ancestor_chain', {
    base: orm.select('employees').where(eq('id', employeeId)),
    step: orm.select('ancestor_chain'),
  })
  .columns(['id', 'name', 'managerId'])
  .dump();
```

Generated SQL:

```sql
WITH RECURSIVE ancestor_chain AS (
  SELECT employees.* FROM employees WHERE employees.id = $1
  UNION ALL
  SELECT ancestor_chain.* FROM ancestor_chain
)
SELECT ancestor_chain.id, ancestor_chain.name, ancestor_chain.manager_id
FROM ancestor_chain
```

### 2. Category tree — depth-limited traversal

When cycles are possible or the tree depth is unbounded, use `maxDepth` to prevent infinite recursion. The depth guard is injected automatically into the step query.

```typescript
// Standalone example: define the schema and compile-only ORM used below.
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, ref, schema } from '@dbsp/core';

const categoryDb = schema({
  categories: {
    id: { type: 'integer', primaryKey: true },
    name: 'string',
    parentId: { type: ref('categories'), nullable: true },
    depth: 'integer',
  },
} as const);
const orm = createOrm({
  schema: categoryDb,
  adapter: createPgCompileOnlyAdapter({
    model: categoryDb.model,
    dbCasing: 'snake_case',
  }),
});

const rootId = 1;

const subtree = await orm
  .recursive('cat_tree', {
    base: orm.select('categories').where(eq('parentId', rootId)),
    step: orm.select('cat_tree'),
    maxDepth: 10,
    depthColumn: 'depth',  // your query must track this column in base+step
  })
  .columns(['id', 'name', 'parentId'])
  .orderBy('id')
  .dump();
```

Generated SQL:

```sql
WITH RECURSIVE cat_tree AS (
  SELECT categories.* FROM categories WHERE categories.parent_id = $1
  UNION ALL
  SELECT cat_tree.* FROM cat_tree WHERE cat_tree.depth < $2
)
SELECT cat_tree.id, cat_tree.name, cat_tree.parent_id
FROM cat_tree
ORDER BY cat_tree.id ASC
```

Parameters: `[$1 = rootId, $2 = 10]`

When the step already has a `.where()` clause, the depth guard is AND-ed in:

```sql
-- step with existing WHERE + maxDepth:
SELECT chain.* FROM chain WHERE chain.name = $2 AND chain.depth < $3
```

### 3. Graph walk with UNION (deduplication)

Use `unionAll: false` to deduplicate complete rows across recursive iterations:

```typescript
// Standalone example: define the schema and compile-only ORM used below.
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, schema } from '@dbsp/core';

const graphDb = schema({
  graphEdges: {
    fromId: { type: 'integer', primaryKey: true },
    toId: { type: 'integer', primaryKey: true },
  },
} as const);
const orm = createOrm({
  schema: graphDb,
  adapter: createPgCompileOnlyAdapter({
    model: graphDb.model,
    dbCasing: 'snake_case',
  }),
});

const startId = 1;

const reachable = await orm
  .recursive('reachable_nodes', {
    base: orm.select('graphEdges').where(eq('fromId', startId)),
    step: orm.select('reachable_nodes'),
    unionAll: false,   // UNION deduplicates across iterations
  })
  .columns(['fromId', 'toId'])
  .dump();
```

Generated SQL uses `UNION` instead of `UNION ALL`:

```sql
WITH RECURSIVE reachable_nodes AS (
  SELECT graph_edges.* FROM graph_edges WHERE graph_edges.from_id = $1
  UNION
  SELECT reachable_nodes.* FROM reachable_nodes
)
SELECT reachable_nodes.from_id, reachable_nodes.to_id
FROM reachable_nodes
```

Note: `UNION ALL` is the default and is faster — it avoids the deduplication pass. Use `UNION` only when you specifically need distinct rows across iterations.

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

Inspect the compiled SQL and parameters without running against the database:

```typescript
// Standalone example: define the schema and compile-only ORM used below.
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, ref, schema } from '@dbsp/core';

const employeeDb = schema({
  employees: {
    id: { type: 'integer', primaryKey: true },
    name: 'string',
    managerId: { type: ref('employees'), nullable: true },
  },
} as const);
const orm = createOrm({
  schema: employeeDb,
  adapter: createPgCompileOnlyAdapter({
    model: employeeDb.model,
    dbCasing: 'snake_case',
  }),
});

const builder = orm.recursive('parent_chain', {
  base: orm.select('employees').where(eq('id', 7)),
  step: orm.select('parent_chain'),
  maxDepth: 20,
});

const { sql, params, intent } = builder.columns(['id', 'name']).dump();
console.log(sql);    // WITH RECURSIVE parent_chain AS (...)
console.log(params); // [7, 20]
```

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
- **A CTE named like its base table needs a schema.** `recursive('nodes', { base: orm.select('nodes'), … })` is
  refused without one, because an unqualified `FROM nodes` in the base would read the CTE itself. With
  `orm.withSchema(…)` the base reads `<schema>.nodes`.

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
