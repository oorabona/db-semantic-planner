---
title: exists() vs existsSubquery()
---

# How to choose between exists() and existsSubquery()

`exists()` and `existsSubquery()` both compile to SQL `EXISTS (SELECT ...)` but they
differ fundamentally in *where the schema knowledge comes from*. The body of `existsSubquery()`
is a structured subquery built with the query builder, not raw SQL: it follows the same quoting
and parameter rules as any other query. `notExists()` and `notExistsSubquery()` are the negated forms.

- **`exists('relation', { where })`** — the planner looks up the declared FK relation,
  auto-emits the join predicate, and weaves in your extra `where` conditions. This is
  the safe, type-guided path when the FK is declared in the schema.

- **`existsSubquery(orm.select(...))`** — you supply the source and its filters. Leave the body without an explicit projection. Unsupported body modifiers are refused at `plan()` on the root SELECT WHERE route. Mutations and the other direct routes refuse them at compilation. Inner table
  aliases are generated distinctly within PostgreSQL’s 63-byte limit. The wrapper
  does not correlate its target with the parent. Relation predicates inside the
  body still resolve declared keys and model casts. Use this form for
  polymorphic tables and other reads outside the schema's declared FK relations.
  A fluent body and its enclosing statement must use the same effective
  schema scope. The body keeps its own filter policy. An
  `orm.withoutDefaultFilters().select(...)` body stays unfiltered. A projection-free
  `SubqueryExpression` is also accepted.

- **`existsSubquery(subquery('table').where(...))`** — the same body without an ORM instance. It has no model, schema
  scope or default filters of its own and takes those in force where the predicate is placed. Placed directly in the
  `WHERE` of an `UPDATE` or `DELETE`, it gets no default filter, while an `orm.select()` body keeps those of its ORM.

## When

Use this table to decide which API to reach for:

| Situation | Recommended API |
|-----------|-----------------|
| Target table has a `ref()` FK to the source | `exists('relation', { where })` |
| Cross-column comparison across FK tables (`f.lastParsed > c.createdAt`) | `exists('relation', { where: gt(..., outerRef(...)) })` |
| Target table has **no FK** to the source (polymorphic, ad-hoc) | `existsSubquery(orm.select(...))` |
| The existence test must use the rows produced by a projection | Name the projected query as a source and read it with a projection-free body |
| You want to correlate with `outerRef()` **and** there is no FK | `existsSubquery(orm.select(...).where(...))` |

## Cheat sheet

| Use case | API | Status |
|----------|-----|--------|
| FK-declared relation, simple existence check | `exists('files')` | Works |
| FK-declared relation + cross-column `where` | `exists('files', { where: gt('lastParsed', outerRef('createdAt')) })` | Works |
| FK-declared relation + `existsSubquery` + `outerRef` | `existsSubquery(orm.select('files').where(gt(..., outerRef(...))))` | Works in query WHERE |
| No FK (polymorphic), plain filter | `existsSubquery(orm.select('auditLog').where(eq('entityType', 'login')))` | Works |
| No FK + `outerRef` correlation inside `existsSubquery` | `existsSubquery(orm.select('t').where(eq('col', outerRef(...))))` | Works in query WHERE |
| No FK + `exists('table', { where })` | `exists('auditLog', { where: ... })` from unrelated table | Refuses undeclared relation at `plan()` |

---

## Case 1 — cross-column comparison (the FK-declared common case)

**Scenario:** a community is "active" when it has at least one file parsed _after_
the community was created. The FK `files.communityId → communities.id` is declared
in the schema.

`exists('files', { where })` is the right tool: the planner auto-emits the FK join
predicate (`communities.id = files_exists_0."communityId"`) and appends your custom
`where` condition as an additional `AND`.

```typescript
import { schema, ref, createOrm, exists, gt, outerRef } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __existsDb = schema({
  communities: {
    id: { type: 'integer', primaryKey: true },
    createdAt: 'timestamp',
  },
  files: {
    id: { type: 'integer', primaryKey: true },
    communityId: ref('communities', { inverse: 'files' }),
    lastParsed: 'timestamp',
  },
} as const);

const __existsOrm = createOrm({
  schema: __existsDb,
  adapter: createPgCompileOnlyAdapter(),
});

const dump = (__existsOrm as any)
  .select('communities')
  .where(exists('files', { where: gt('lastParsed', outerRef('createdAt')) }))
  .dump();

expect(dump.sql).toBe('SELECT communities.* FROM communities WHERE EXISTS (SELECT 1 FROM files AS files_exists_0 WHERE communities.id = files_exists_0."communityId" AND files_exists_0."lastParsed" > communities."createdAt")');
```

Key observations:

- The FK join condition is **auto-emitted** — you do not write it.
- `outerRef('createdAt')` resolves to the outer table alias (`communities."createdAt"`).
- No bound parameters — both sides of `>` are column references, not values.

### Explicit correlation with existsSubquery()

A subquery body in query WHERE resolves `outerRef()` against its immediately enclosing query when unqualified. Qualified references search enclosing queries nearest first: in each query, a written include key wins, then the alias of a join or the [name or path of an include](./joins.md#names-in-columns-sorts-and-groups); otherwise the logical table must have exactly one range in that query. Multiple ranges are refused as ambiguous, naming their aliases:

```typescript
import { createOrm, existsSubquery, gt, outerRef, ref, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __existsSubqueryCorrelatedDb = schema({
  communities: { id: { type: 'integer', primaryKey: true }, createdAt: 'timestamp' },
  files: { id: { type: 'integer', primaryKey: true }, communityId: ref('communities', { inverse: 'files' }), lastParsed: 'timestamp' },
} as const);

const __existsSubqueryCorrelatedOrm = createOrm({
  schema: __existsSubqueryCorrelatedDb,
  adapter: createPgCompileOnlyAdapter(),
});

__existsSubqueryCorrelatedOrm
  .select('communities')
  .where(existsSubquery(__existsSubqueryCorrelatedOrm.select('files').where(gt('lastParsed', outerRef('createdAt')))))
  .dump();
```

Generated SQL:

```sql
SELECT communities.* FROM communities WHERE EXISTS (SELECT 1 FROM files AS files_sq WHERE files_sq."lastParsed" > communities."createdAt")
```

**Use `exists('relation', { where })` whenever you have an FK-declared relation.**

---

## Case 2 — no FK relation (polymorphic / ad-hoc)

**Scenario:** filter users who have a `login` entry in `auditLog`. The `auditLog`
table uses a polymorphic pattern (`entityType` + `entityId`) with no `ref()` to
`users`, so `exists()` cannot resolve the relation.

`existsSubquery(orm.select(...))` lets you build the subquery
with the filter you want:

```typescript
import { createOrm, existsSubquery, eq, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const __existsSubqueryDb = schema({
  users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
  auditLog: { id: { type: 'integer', primaryKey: true }, entityType: 'text', entityId: 'integer' },
} as const);

const __existsSubqueryOrm = createOrm({
  schema: __existsSubqueryDb,
  adapter: createPgCompileOnlyAdapter(),
});

const dump = (__existsSubqueryOrm as any)
  .select('users')
  .where(existsSubquery(__existsSubqueryOrm.select('auditLog').where(eq('entityType', 'login'))))
  .dump();

// SQL produced:
//   SELECT users.* FROM users
//   WHERE EXISTS (
//     SELECT 1 FROM "auditLog" AS "auditLog_sq"
//     WHERE "auditLog_sq"."entityType" = $1
//   )
// params: ["login"]
```

`notExistsSubquery()` takes the same bodies and keeps the rows without a match:

```typescript
import { createOrm, notExistsSubquery, eq, outerRef, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const orm = createOrm({
  schema: schema({
    users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
    auditLog: { id: { type: 'integer', primaryKey: true }, entityType: 'text', entityId: 'integer' },
  } as const),
  adapter: createPgCompileOnlyAdapter(),
});

const withoutEntry = orm
  .select('users')
  .where(notExistsSubquery(orm.select('auditLog').where(eq('entityId', outerRef('id')))))
  .dump();

expect(withoutEntry.sql).toBe('SELECT users.* FROM users WHERE NOT (EXISTS (SELECT 1 FROM "auditLog" AS "auditLog_sq" WHERE "auditLog_sq"."entityId" = users.id))');
```

### The same table without an ORM instance

`subquery('auditLog')` builds the body from the table name alone. `outerRef('id')` ties each audit entry to the user being
tested, so this query keeps the users who have at least one entry of their own:

```typescript
import { and, createOrm, eq, existsSubquery, outerRef, schema, subquery } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const auditDb = schema({
  users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
  auditLog: { id: { type: 'integer', primaryKey: true }, entityType: 'text', entityId: 'integer' },
} as const);
const auditOrm = createOrm({ schema: auditDb, adapter: createPgCompileOnlyAdapter() });

const audited = auditOrm
  .select('users')
  .where(
    existsSubquery(
      subquery('auditLog').where(and(eq('entityType', 'user'), eq('entityId', outerRef('id')))),
    ),
  )
  .dump();

expect(audited.sql).toBe('SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM "auditLog" AS "auditLog_sq" WHERE "auditLog_sq"."entityType" = $1 AND "auditLog_sq"."entityId" = users.id)');
expect(audited.params).toEqual(['user']);
```

### Undeclared relations refuse during planning

`exists('auditLog', { where: ... })` requires a declared relation from the source table. Without it, `plan()` refuses and suggests a projection-free `existsSubquery(orm.select(...))` body. `.dump()` reports the same refusal before SQL emission. A declared relation also needs declared foreign keys. Use the explicit subquery above for the polymorphic case.

## Migrate a projected existence body

Remove the projection to test for source rows that satisfy the same filters. To test rows produced by the projection, put that projection in a separate source and query it with a projection-free body. Both choices apply to `EXISTS` and `NOT EXISTS`. Verify the matched rows before using either in an `UPDATE` or `DELETE`.

Replace an old `existsSubquery(subquery('scores').select('id').where(filter))` with `existsSubquery(subquery('scores').where(filter))`, which keeps the same default-filter policy, or with `existsSubquery(orm.select('scores').where(filter))`, using an ORM with the original default-filter policy. You can also pass a `SubqueryExpression` whose intent omits `select`.

For example, suppose no visible row has a score of 20. The filtered source is empty, while `.count()` on that source produces one row with a count of zero. Testing the filtered source makes `EXISTS` false and `NOT EXISTS` true. Testing the count's output reverses both results.

```typescript
import { createOrm, eq, not, existsSubquery, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const migrationOrm = createOrm({
  schema: schema(
    {
      targets: { id: 'integer', score: 'integer' },
      scores: { id: 'integer', score: 'integer', visible: 'boolean' },
    },
    undefined,
    { defaultFilters: { scores: eq('visible', true) } },
  ),
  adapter: createPgCompileOnlyAdapter(),
});
const source = migrationOrm.select('scores').where(eq('score', 20));
const filteredRows = migrationOrm.select('targets').where(not(existsSubquery(source)));
const countRows = migrationOrm.withCte('counted').as(source.count())
  .query((db) => db.select('targets').where(existsSubquery(db.select('counted'))));

const filtered = filteredRows.dump();
if (
  filtered.sql !== 'SELECT targets.* FROM targets WHERE NOT (EXISTS (SELECT 1 FROM scores AS scores_sq WHERE scores_sq.score = $1 AND scores_sq.visible = $2))' ||
  JSON.stringify(filtered.params) !== '[20,true]'
) {
  throw new Error('Expected the NOT EXISTS body to keep both source filters');
}

const counted = countRows.dump();
if (
  counted.sql !== 'WITH counted AS (SELECT count(*) FROM scores WHERE scores.visible = $1 AND scores.score = $2) SELECT targets.* FROM targets WHERE EXISTS (SELECT 1 FROM counted AS counted_sq)' ||
  JSON.stringify(counted.params) !== '[true,20]'
) {
  throw new Error('Expected the COUNT source to keep both source filters');
}
```

In a correlated query, keep the correlation inside the source that produces the projected rows. When writing that source in SQL, copy its effective filters, including the default filters that applied to its body. This SQL updates rows with a positive count of visible scores matching the target.

```sql
UPDATE targets AS t
SET score = 99
WHERE EXISTS (
  SELECT 1
  FROM LATERAL (
    SELECT count(*) FROM scores AS s WHERE s.score = t.score AND s.visible = true
    HAVING count(*) > 0
  ) AS counted
)
RETURNING t.id;
```

Keep the previous default-filter policy when issuing the replacement body. Use `orm.withoutDefaultFilters().select(...)` when the old body ran without default filters, including an unissued body in a mutation WHERE.

---

## Known limitations

### Correlation scope

Query WHERE subquery bodies support `outerRef()` for scalar comparisons, `inSubquery()` and `existsSubquery()`. Nested same-table `existsSubquery()` bodies compile with distinct generated aliases and share parameter numbering. Unqualified `outerRef()` binds to the immediately enclosing query; qualified `outerRef('posts.id')` searches enclosing queries nearest first. In each query, a written include key wins, then the alias of a join or the [name or path of an include](./joins.md#names-in-columns-sorts-and-groups); otherwise a logical-table match requires exactly one range of that table in that query. Multiple ranges are refused as ambiguous, naming their aliases; no match in any enclosing query is refused as not visible. A manual `.join()` qualifier repeating an emitted range (root, implicit or explicit alias) is refused; the root logical name is also reserved. Generated subquery aliases are reallocated. Root WHERE resolves correlation even alongside dotted relation paths; see [WHERE qualifiers](./joins#where-qualifiers-and-planning). Direct outer references in join include `where` search its immediate source and then ancestor scopes. Correlated bodies in `existsSubquery`, `notExistsSubquery`, `inSubquery`, and scalar comparisons inside include `where` retain their legacy refusals at `plan()`; uncorrelated bodies remain supported.

### Relation predicate limits

Undeclared relations, missing declared keys, many-to-many traversal and the `recursive` option refuse at `plan()`. A condition on an `ancestors` or `descendants` role reads every level; see [Conditions on a Hierarchy](./includes.md#conditions-on-a-hierarchy). `exists()` can join declared relations through its `include` option; arbitrary subquery joins remain unsupported.

### JOIN-inside-subquery and HAVING-aggregate-inside-subquery

`existsSubquery()` does not support arbitrary joins or HAVING inside its body. For those patterns, use raw SQL via the adapter's escape
hatch or restructure the query as a lateral join.

---

## Related

- [Relations & Includes](./includes.md) — relation-based data loading (not filtering)
- [Expression Primitives](./expression-primitives.md) — `outerRef()`, `op()`, `ref()`, `cast()`
- [Joins](./joins.md) — manual JOIN API as an alternative to EXISTS for filter-with-data patterns
- [ORM API Reference](/api/orm-api) — `subquery()` builder full reference

Compilation follows [Authored intent and execution authority](./observability.md#authored-intent-and-execution-authority).
