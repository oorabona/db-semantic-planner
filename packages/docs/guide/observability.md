---
title: Observability
---

# Observability

Select and mutation builders in `@dbsp/core` can compile their statements with `.dump()`. A SQL dump includes `sql`, bound values in `params`, and a plan when semantic planning applies. Subquery builders return a query intent from `.dump()`.

---

The spelling of the generated SQL (qualifiers, generated aliases, casts) may change in a minor version; its meaning and its bound parameters may not.

## dump()

Call `.dump()` on a select builder to inspect its plan, SQL and bound values.

```typescript
import { eq } from '@dbsp/core';

const dump = orm.select('users')
  .where(eq('active', true))
  .include('posts')
  .dump();

console.log(dump.sql);
// SELECT "t0"."id", "t0"."name", ..., json_agg(...) AS "posts"
// FROM "users" AS "t0"
// LEFT JOIN "posts" AS "t1" ON "t1"."author_id" = "t0"."id"
// WHERE "t0"."active" = $1
// GROUP BY "t0"."id"

console.log(dump.params);
// [true]

console.log(dump.plan?.decisions);
// [{ type: 'include-strategy', context: { relation: 'posts', ... }, choice: 'json_agg', reasoning: '...', ... }]

console.log(dump.plan?.warnings);
// [] — empty means no performance concerns
```

### Dump structure

```typescript
type Dump = {
  sql:    string;                        // Compiled SQL with $N parameters
  params: readonly unknown[];            // Bound parameter values, in order
  readonly plan?: PlanReport | undefined; // Planner decisions, warnings, and metadata
  meta?: {
    schema?:        string;  // Schema name if using orm.withSchema()
    queryName?:     string;  // Optional label set with .as()
    correlationId?: string;  // Tracing ID
    compiledAt?:    Date;
    compileCache?:  import('@dbsp/types').DumpMeta['compileCache'];  // Fluent reads with compile caching enabled
  };
};
```

> **Note:** `plan` is omitted for set-operation dumps (UNION / INTERSECT / EXCEPT) and for NQL `with` (CTE) and set-operation queries, because those queries bypass the semantic planner. Use `dump.plan?.decisions` or guard with `if (dump.plan)` when writing observability hooks that need to be generic across all query types.

`compileCache` describes the shape compiled by this `dump()`. The report has a `state` and, for bypassed or rejected shapes, a `reason`. For an unlocked builder without hooks or a tighter limit, `first()` uses the shape reported by `builder.limit(1).dump()`. See [Compiled read cache](/guide/production#compiled-read-cache).

---

## Plan Decisions

The `plan.decisions` array records every choice the planner made and why. Use it to understand what the planner did and to verify behaviour in tests.

```typescript
const dump = orm.select('users').include('posts').dump();

for (const decision of dump.plan?.decisions ?? []) {
  console.log(decision.type, decision.choice, decision.reasoning);
}
// include-strategy json_agg Relation users.posts (hasMany, cardinality: many) - using json_agg selected by nested output
```

Common decision types:

| Type | Description |
|------|-------------|
| `include-strategy` | Which SQL strategy was chosen for an `.include()` call |
| `filter-strategy` | `exists` for a relation predicate, with no alternatives; a condition on a recursive role adds one decision, `one-level`, `recursive-set` or `recursive-per-row` ([which query is written](./includes.md#which-query-is-written)). For an NQL query with bindings, the plan covers the final query, not the bindings |
| `cte-extraction` | Whether a subquery was lifted into a CTE |
| `join-type` | INNER vs LEFT JOIN for a relation |

---

## Warnings

`plan.warnings` is an array of advisory messages. An empty array means the planner has no concerns.

```typescript
const dump = orm.select('users').include('posts').include('posts.comments').dump();

for (const w of dump.plan?.warnings ?? []) {
  console.warn(w.type, w.message);
}
// performance  "Deep nesting may produce large intermediate result sets"
```

Warnings do not stop execution — they surface potential performance or correctness concerns for you to act on.

---

## Compile-Only Mode

For CLI tooling, SQL preview, or offline testing, use `createPgCompileOnlyAdapter()`. It constructs a normal PostgreSQL adapter without a connection, so planning, compilation, and `.dump()` work without a database. Execution methods remain present and refuse at runtime with the attempted operation and a pointer to `createPgAdapter(pool)`.

```typescript
import { createOrm, eq } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const orm = createOrm({
  schema: db,
  adapter: createPgCompileOnlyAdapter(),
});

const dump = orm.select('users')
  .where(eq('active', true))
  .dump();

console.log(dump.sql);    // SELECT "t0".* FROM "users" AS "t0" WHERE "t0"."active" = $1
console.log(dump.params); // [true]
```

This is the recommended pattern for integration with migration tools, schema diffing, and test assertions that verify SQL output.

---

## Correlation IDs in dumps and hooks

Attach a correlation ID to a dump to annotate that compile-only result:

```typescript
import { schema, createOrm, eq } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ users: { id: 'integer', name: 'string' } } as const);
const orm = createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const userId = 1;
const requestId = 'req-123';

const dump = orm.select('users')
  .where(eq('id', userId))
  .dump({ queryName: 'fetch-user', correlationId: requestId });

console.log(dump.meta?.correlationId); // 'req-123'
console.log(dump.meta?.queryName);     // 'fetch-user'
```

The correlation ID appears in `dump.meta.correlationId` and is not sent to PostgreSQL. `.dump()` does not mutate the builder, so this value is not propagated to a later `.all()` call or its hook context. To add a correlation ID to an executing query's hook context, return it from `beforeQuery`:

```typescript
import { createHookManager } from '@dbsp/core';

const hooks = createHookManager().beforeQuery((ctx) => ({
  ...ctx,
  correlationId: 'req-123',
}));
```

---

## Query Hooks

`@dbsp/core` provides lifecycle hooks at the ORM instance via `createHookManager()`. Use `beforeQuery` / `observeAfterQuery` for cross-cutting concerns such as logging, metrics, and slow-query detection:

```typescript
// doctest: skip — requires real PostgreSQL pool
import { createOrm, createHookManager, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ users: { id: 'integer', name: 'string' } } as const);

const hooks = createHookManager()
  .beforeQuery((ctx) => {
    logger.debug({ table: ctx.table, operation: ctx.operation, correlationId: ctx.correlationId }, 'query start');
    return ctx;
  })
  .observeAfterQuery((ctx, results) => {
    if (ctx.duration && ctx.duration > 1000) {
      logger.warn({ durationMs: ctx.duration }, 'slow query');
    }
    metrics.histogram('db.query.duration', ctx.duration ?? 0);
  });

const orm = createOrm({ schema: db, adapter: createPgAdapter(pool), hooks });
```

| Hook | Type | When called |
|------|------|-------------|
| `beforeQuery` | `BeforeQueryHook` | Before the query executes |
| `observeAfterQuery` | `AfterQueryObserver` | After successful query execution only; cannot replace results |
| `afterQuery` | `AfterQueryHook` | After successful query execution only |
| `onError` | `OnErrorHook` | When a statement fails; [`phase` names the stage](#which-stage-failed) |

Hooks are for cross-cutting observation and adjustment of a statement: logging, metrics, slow-query detection, correlation, and narrowing a read the hook may change. They are not an isolation boundary. A rule that must hold on every read — a tenant, a soft-delete — belongs in [default filters](#pattern-soft-delete-default-where-filter), which apply to every table scan of a read, within their documented scope, opt-outs and refusals.

The context, the statement and the rows a hook receives are read-only. A hook adjusts a read by what it returns; what it writes in place into the objects it receives is not part of the contract, and no protection against such writes is promised.

### Which stage failed

`onError` runs once when an error leaves the hook sequence of a fluent or NQL statement, and `phase` names the stage it left:

| `phase` | What failed | `sql` |
|---|---|---|
| `beforeQuery`, `beforeMutation` | A before hook threw, or the context it returned was refused | absent |
| `prepare` | Planning or compiling the statement, or a check made on it there | absent |
| `execute` | Running the statement, decoding the rows the server returned included | present |
| `hydrate` | Adding the included relations to the rows of a read | present |
| `afterQuery` | An after hook, or preparing what it receives; the read had completed | present |
| `afterMutation` | An after hook, preparing what it receives, or reading the list it returned; the statement had completed | present |

- A hook error reaches `onError` only when `onHookError` does not return `'continue'` for it.
- `afterMutation` says that the statement completed, not that the write lasts: an enclosing transaction can still roll it back. `execute` does not say whether the write happened: the connection can be lost after the server committed.
- `inTransaction` is the marker the before hook of the same statement received: `true` for a statement issued on the `tx` of `orm.transaction()` and for the steps of an NQL program that opens its own transaction, also when they failed before running, and absent otherwise. It does not look at the connection, so an ORM created on a client that already opened a transaction does not set it, and neither do `listAncestors()` and `listDescendants()`, nor the errors of a `stream()`.
- `sql` is the text of the statement. Bound values are not in it, but values written into the text with `literal()` or `sql()` are, so treat it as you treat your data before logging it.
- The first `onError` hook receives the error of the statement. An `Error` that a hook returns replaces it for the next hooks and for the caller; a hook that returns nothing or throws leaves it as it was. The statement waits for these hooks before it rejects.
- An error raised outside that sequence reaches the caller without `onError`: NQL text that does not parse, a refusal made before the hooks start (`affectedRows()` on an adapter without that support, an NQL statement on an adapter without a connection), or any failure of a statement issued from inside a hook of the same store.
- `stream()` differs: planning, compilation and adapter iterator failures from `stream().next()` reach the caller without `onError`. Outside a hook of the same store, `stream().throw(error)` calls `onError` in phase `afterQuery` without `sql` when `error` is an `Error` instance, even before the first `next()`. Other thrown values bypass `onError` and go to the adapter iterator's `throw()` method when available.

This example records a duplicate key. The error of the database driver keeps its `code`:

```typescript
// doctest: real-db-only — a duplicate key needs a live PostgreSQL connection
import { createHookManager, createOrm, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';

const accounts = schema({
  users: { id: 'uuid', name: 'string', email: 'string', createdAt: 'timestamp', active: 'boolean' },
} as const);

const failures: { phase: string; sql: string | undefined; code: unknown }[] = [];
const stagePool = new Pool({ connectionString: process.env.DATABASE_URL });
const stageOrm = createOrm({
  schema: accounts,
  adapter: createPgAdapter(stagePool),
  hooks: createHookManager().onError((ctx) => {
    failures.push({
      phase: ctx.phase,
      sql: ctx.sql,
      code: (ctx.error as { code?: unknown }).code,
    });
    return undefined;
  }),
});

const row = { id: crypto.randomUUID(), name: 'Ada', email: 'ada@example.com', createdAt: new Date(), active: true };
const insertUser = () => stageOrm.into(stageOrm.tables.users).values(row).execute();

try {
  await insertUser();
  await insertUser().catch(() => undefined);

  const [failure] = failures;
  if (failures.length !== 1 || failure?.phase !== 'execute' || failure.code !== '23505') {
    throw new Error(`unexpected failures: ${JSON.stringify(failures)}`);
  }
  if (failure.sql !== 'INSERT INTO users (id, name, email, "createdAt", active) VALUES ($1, $2, $3, $4, $5)') {
    throw new Error(`unexpected SQL: ${failure.sql}`);
  }
} finally {
  await stagePool.end();
}
```

### Reads that run the query hooks

The following reads from an ORM instance (`orm`, a transaction's `tx`, `withSchema()`) run the query hooks once per statement:

- fluent `select(...).all()`, `first()` and `exists()`, and `stream()` (`beforeQuery` only);
- fluent `union`, `unionAll`, `intersect`, `intersectAll`, `except`, `exceptAll` reads (`all()`, `first()`), and `withCte(...).query(...)` and `recursive(...)` reads (`all()` and its `execute()` alias);
- NQL `all()`, `first()` and `run()`, for every read shape: a plain read, a read with bindings, a CTE read, a set operation;
- in an NQL program, each read that executes as its own statement — a binding kept across a later mutation, and the final read — in statement order, inside the program's transaction (`inTransaction: true`); a binding inlined into a later statement does not run them on its own.

`explain()` on a `select()` or `orm.from()` builder, a set operation or an NQL read runs `beforeQuery` with `resultType: 'all'`. `onError` receives the error of a `beforeQuery` hook that propagates, and the one of planning or compiling the read (phase `prepare`), without `ctx.sql` because nothing is compiled yet. It also receives the error of the adapter when it asks for the plan, in phase `execute`, and `ctx.sql` is then the read: a `position` in PostgreSQL's error counts from the start of the `EXPLAIN` command, so it does not point into `ctx.sql`. `explain()` has no rows, so neither `observeAfterQuery` nor `afterQuery` runs. See [EXPLAIN for Optimization](/guide/production#explain-for-optimization).

A terminal that delegates to `all()` or `first()` (`firstOrThrow()`, `byId()`, `byIds()`) runs what its delegate runs. `paginate()` runs one sequence for its data read and a second for its count; only the first with `withCount: false`. Raw SQL terminals from `orm.sql()`, `selectExpression(...).execute()` and a builder created by `createRawCteBuilder` without an ORM run no query hook. `orm.sql().dump()` exposes the original SQL and bound values without execution or a planner report.

PostgreSQL `cursorPaginate()` runs the hooks once per page. `beforeQuery` sees the authored order, including for backward traversal, and a SQL limit of page size plus one. The effective source, filters and order determine the page and its resume predicate. A hook may set the SQL limit to zero for an empty read. A positive offset or a positive SQL limit smaller than the required lookahead causes the paginated statement to be refused. The after-query phase starts with the hydrated page in its authored order, with the extra row and private cursor columns removed. A hook that returns a value other than `null` or `undefined` replaces the rows seen by the next hook.

A `beforeQuery` hook may change the intent of a read compiled from that intent alone: a fluent single-intent read (a `select()` with its joins and includes), or an NQL read without bindings (not its source: an NQL read is compiled from its text for the source written in it, while a fluent read is planned from its intent on each call). It cannot change the other reads, which carry `ctx.fixed`:

| Read | `ctx.fixed` | Why a hook cannot change it |
|---|---|---|
| CTE read (`withCte()`, `recursive()`, NQL `with`) | `true`, with `ctx.statement` | It is compiled from its source into several parts, and a hook can change only one of them. |
| set operation (fluent or NQL) | `true`, with `ctx.statement` | Same. |
| NQL read with bindings | `true` | Same. |
| NQL program read step | `true` | The program has already set its intent and its dependencies. |

A fixed read requires the original `intent` and `statement` objects in a `beforeQuery` return. A replacement is refused even when it is a shallow copy such as `{ ...ctx.intent }`. Use `if (ctx.fixed) return ctx;` in synchronous and asynchronous hooks that adjust reads. A synchronous hook can also return `undefined`. Each accepted context return forwards its `correlationId`. A hook that returns a new context must carry the incoming `correlationId` to preserve it. Only CTE and set-operation reads carry `ctx.statement`, including NQL set operations over bindings. The common guard for all fixed reads is `ctx.fixed`.

A mutable NQL read preserves its authored source. If a hook changes `from` or `batchValuesSource`, the context keeps the incoming intent and carries the returned `correlationId`.

`PgAdapterOptions` (the second argument to `createPgAdapter`) does not accept query callbacks — use ORM-level hooks via `createHookManager()` instead.

### Observer diagnostics

Observer failures and snapshot skips are sent to the optional ORM-level
`onObserverError` sink. It is always non-fatal: its return value is ignored,
and an exception from the sink is contained. `onHookError` remains the
control-flow handler for before-hooks and result transformers only. Its
`'abort'` result has no effect on observers.

```typescript
import { createHookManager, createOrm, schema } from '@dbsp/core';
import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ users: { id: 'integer', name: 'string' } } as const);
const hooks = createHookManager();
const telemetry = {
  captureException(_error: unknown, _context: unknown) {},
};

const orm = createOrm({
  schema: db,
  adapter: createPgCompileOnlyAdapter(),
  hooks,
  onObserverError(error, observerName, phase) {
    telemetry.captureException(error, { observerName, phase });
  },
});
```

---

## ORM-instance hooks

`@dbsp/core` provides a lifecycle hook system at the ORM instance. These hooks let you compose cross-cutting concerns — soft-delete default filters, audit trails, per-request metrics — as reusable units that attach to the ORM at creation time.

### Hook registration

Create a `HookManager` with `createHookManager()` and chain your hooks before passing it to `createOrm()`. Each ORM uses a **frozen** copy of the manager's hooks: registering a hook on the unfrozen manager afterwards returns a new manager, which that ORM does not use, and registering on a manager frozen with `.freeze()` throws.

```typescript
// doctest: skip — requires real PostgreSQL pool; illustrates hook registration pattern
import { createOrm, createHookManager, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';

const db = schema({ users: { id: 'integer', name: 'string', deletedAt: 'timestamp' } } as const);

const hooks = createHookManager()
  .beforeQuery((ctx) => {
    console.log(`[${ctx.table}] ${ctx.operation} starting`);
    return ctx;
  })
  .observeAfterQuery((ctx, results) => {
    console.log(`[${ctx.table}] returned ${Array.isArray(results) ? results.length : 1} row(s) in ${ctx.duration}ms`);
  });

const orm = createOrm({ schema: db, adapter: createPgAdapter(pool), hooks });
```

Source: `packages/core/src/dx/hooks.ts` — `createHookManager()` returns a `HookManager`.

### Observer and transformer hook types

Observers receive an `unknown` result and cannot replace it; their return values are ignored. The existing parametric `after*` hooks are result-preserving transformers. All are defined in `packages/core/src/dx/hooks.ts`.

| Hook | Type | Context | Can transform |
|------|------|---------|---------------|
| `beforeQuery` | `BeforeQueryHook` | `QueryHookContext` | May change a mutable read. On a fixed read, it may add correlation metadata while keeping the original intent and statement objects. |
| `observeAfterQuery` | `AfterQueryObserver` | `QueryHookContext` | No |
| `afterQuery` | `AfterQueryHook` | `QueryHookContext` | Yes — preserve result shape |
| `beforeMutation` | `BeforeMutationHook` | `MutationHookContext<T>` | Yes — return or edit `data` |
| `observeAfterMutation` | `AfterMutationObserver` | `MutationHookContext` | No |
| `afterMutation` | `AfterMutationHook` | `MutationHookContext<T>` | Yes — preserve result shape |
| `onError` | `OnErrorHook` | `ErrorHookContext` | May return an `Error` that replaces the one the caller receives |

Each hook receives a **frozen** context object (`Object.freeze` is applied at construction time). Before-hooks can modify the context by returning a new one; transformers can return the same result shape; observer return values are ignored. Each observer receives its own `structuredClone` snapshots of both the result and the context, including mutable `intent`, `data`, and `parameters` members, so it cannot affect callers, transformers, or another observer. If either snapshot cannot be cloned, that observer is skipped and `onObserverError` receives the observer name and the cloning error. It never receives a live fallback value.

Shared-memory buffers are outside this observer snapshot contract because `structuredClone` preserves their shared backing store. PostgreSQL driver results on supported paths are plain data and do not use them.

### Hook context fields

**`QueryHookContext`** (beforeQuery / afterQuery):

| Field | Available in | Description |
|-------|-------------|-------------|
| `table` | both | The read's source: its root table, or for a CTE read or a set operation the `from` of `intent`, which can be a CTE or binding name |
| `operation` | both | Always `'select'` |
| `intent` | both | The read's `QueryIntent`; for a CTE read its outer query, for a set operation its left-most operand |
| `statement` | both | On CTE and set-operation reads, the original composed statement with its CTEs or its operator and operands, including their query-local names. A fluent set-operation operand planned during composition already shows its default filter. The other leaves get their filters at compilation. The `first()` terminal can apply its row limit to a separate set-operation compiler input. |
| `fixed` | both | `true` on a read a `beforeQuery` hook cannot change |
| `schemaName` | both | Schema if `withSchema()` was used |
| `inTransaction` | both | Whether inside `orm.transaction()` or an NQL program's transaction |
| `correlationId` | both | Optional value returned by a `beforeQuery` hook |
| `resultType` | both | `'all'`, `'first'`, or `'exists'` |
| `sql` | afterQuery only | Compiled SQL string |
| `parameters` | afterQuery only | Bound parameters (may contain PII) |
| `duration` | afterQuery only | Execution time in ms |

`resultType` has only three reachable values:

| Terminal execution | `resultType` |
|---|---|
| `all()` — including a builder modified by `count()` or another aggregate method — and NQL `run()` | `'all'` |
| `first()` (fluent, set operation, NQL) | `'first'` |
| `exists()` | `'exists'` |
| a read step of an NQL program other than the final read | `'all'` |

NQL `run()` discards its result: its `afterQuery` hooks receive the rows as read, with an include's transport field (for example `author_posts_json`) in place of the hydrated relation.

Aggregate methods, including `count()`, modify the builder. They are materialized by a terminal such as `all()`; they are not separate terminal result types. This is a breaking type-surface change shipped in the same major version.

**`MutationHookContext<T>`** (beforeMutation / afterMutation) adds:

| Field | Description |
|-------|-------------|
| `operation` | `'insert'`, `'update'`, `'delete'`, `'upsert'` |
| `intent` | The mutation intent AST |
| `cardinality` | `'single'` or `'bulk'` |
| `data` | The values being written (see below) |
| `correlationId` | Optional value set by a `beforeMutation` hook |
| `duration` | afterMutation only — ms from the start of the hooks to the end of the database execution |
| `affectedRows` | afterMutation only — row count |

`data` per operation:

| `operation` | `data` |
|---|---|
| `insert`, `upsert` | The row, or the rows array when there are several |
| `update` | The `set` object |
| `batchUpdate` | The rows array of `batchSet()`, match keys included (always `'bulk'`) |
| `delete`, `insert_from`, `upsert_from` | None |

In an NQL tag mutation, an interpolated value (`${value}`) is a `{ kind: 'param', value }` cell; a literal written in the statement is the plain value (or the form the NQL compiler gives it).

### Changing written values in `beforeMutation`

A `beforeMutation` hook may change only `data` — by returning a context with new `data` or by editing `data` in place — and may set `correlationId`. The statement executes the values the hooks leave, and `afterMutation` and `observeAfterMutation` receive the executed intent. `onError` receives the intent of the last accepted values: the one that was compiled when the failure came after compilation, and the one the statement would have executed when a `beforeMutation` hook failed.

- Returned values pass the checks of the method that writes them: `values()` for insert and upsert (non-empty rows, declared columns, the same keys on every upsert row, value coercion), `set()` plus the at-least-one-field rule for an update, and `batchSet()` for a batch (every row carries the match keys, every row has the same keys). For insert and upsert, a one-element rows array is normalised to its row; a batch keeps its rows array.
- Any other changed key — `intent`, `schemaName`, `cardinality` that does not match the returned `data`, an extra key such as `returning`, an after-mutation field such as `sql` — is refused by name with an `InvalidOperationError`, so a returned context cannot add or drop a WHERE predicate: scoping an UPDATE or DELETE stays the caller's `where()`. The intent a hook receives is frozen at the top level; editing the objects inside it (the WHERE tree, conflict targets, match columns) is unsupported.
- A fluent upsert's `doUpdate(set)` keeps its own assignments; `doUpdate()` without arguments derives them from the accepted row. An NQL upsert has a single row, which feeds both its insert and its conflict branch.
- An NQL hook can edit the `.value` of an issued interpolation cell or return `param(value)` as its replacement. Subsequent hooks receive an editable issued cell. A plain object supplied as a replacement is data. Interpolations refuse `undefined`, `NaN` and `Infinity`; `null` binds SQL `NULL`.
- Each hook gets its own shallow descriptor copies of ordinary documents, with one copy per source object. Accessing a getter through the hook's candidate uses the copy as its receiver. At transport, an intact document's getter uses the original receiver and an edited document's getter uses the accepted copy. A direct read of the application's original object is independent.
- After hooks, the library reads each accepted data slot once when choosing the PostgreSQL transport and uses that value for validation and binding. A hook's own reads and a custom serializer's reads are independent.
- A refused return or a throwing hook goes to `onHookError`. With `'continue'`, the next hook and the statement receive the last accepted top-level values. Nested objects can be shared. A deferred cell that survives the hooks and fails when read at transport aborts before SQL submission with a column error.
- A custom serializer keeps its original instance. Return a replacement value when an edit to the hook-local copy would be invisible to the original serializer. An unresolved serializer accessor on such an edited copy also causes refusal before submission.
- Each execution and each `dump()` has independent row containers. Editing the top-level fields of an ordinary document in the hook copy or in a `dump()` result leaves the application document unchanged.

The example handles a single row and a rows array:

```typescript
import { createHookManager, type BeforeMutationHook } from '@dbsp/core';

const stampSource: BeforeMutationHook = (ctx) => {
  if (ctx.operation !== 'insert') return ctx;
  const rows = Array.isArray(ctx.data) ? ctx.data : [ctx.data];
  const data = rows.map((row) => ({
    ...(row as Record<string, unknown>),
    source: 'api',
  }));
  return { ...ctx, data } as typeof ctx;
};

// An async hook that edits `data` in place returns `ctx`.
const stampInPlace: BeforeMutationHook = async (ctx) => {
  if (ctx.operation === 'update') {
    (ctx.data as Record<string, unknown>).source = 'api';
  }
  return ctx;
};

const __stampHooks = createHookManager().beforeMutation(stampSource).beforeMutation(stampInPlace);
void __stampHooks;
```

### Concurrency and re-entrancy

Each fluent query terminal, `stream()`, fluent mutation, NQL read and NQL tag mutation runs its own hooks, including when operations run concurrently on the same ORM. A query or mutation issued from inside a hook — awaited, or scheduled from it with a timer — skips the hooks of the same store, so a hook cannot recurse into itself. Two ORMs created from one manager frozen with `.freeze()` share a store; two ORMs created from the same unfrozen manager each get their own.

A statement that combines builders of two ORM instances runs the hooks of the instance that executes it: the chain's ORM for `withCte()` and `recursive()`, the left-most operand's ORM for a set operation.

Inside a transaction — `orm.transaction()`, or the transaction an NQL program opens — a hook that awaits a read issued through the root ORM, or any ORM on the same pool, needs another pool connection while the transaction holds one. On a pool of one connection it waits forever without `connectionTimeoutMillis`, or fails when that timeout expires (measured with `max: 1`: the transaction never settles; with `max: 2` it does). A read through a `tx` that owns the active transaction scope runs on that transaction's connection; an NQL program does not hand its own transaction adapter to the hook, and inside `orm.transaction()` the parent `tx` does not own the savepoint a `tx.nql` program opens, so a read through it from the hook is refused by the savepoint ownership check. A query hook whose exception propagates on a read inside a transaction — an `afterQuery` included — fails that statement with that exception, or with the error `onError` returns in its place; when `onHookError` returns `'continue'` for it, the read goes on and nothing fails. The transaction rolls back its earlier writes when the error leaves its callback: always for a read step of an NQL program, and in `orm.transaction(async (tx) => …)` unless the callback catches it. Code that must never fail a statement belongs in `observeAfterQuery`: an exception the observer throws goes to `onObserverError` and never reaches the statement. That does not cover SQL the observer runs itself: a statement of its own that fails inside the transaction leaves the transaction failed, whatever happens to the exception.

### NQL tag mutations

NQL tag mutations use the same mutation hook pipeline as fluent mutation builders when they execute through `.all()` or `.run()`. A mutation `.dump()` returns SQL and bound values in `params` without executing or firing hooks.

When a PostgreSQL NQL read or mutation supplies native array cells to a later runtime binding, its after-hooks and observers receive the SQL PostgreSQL executed, including the private projection and any native array input guard. In phase `execute` and later, `onError` receives, for a read or a mutation, the last SQL the adapter recorded: the rewritten statement, the text of its first `Describe`, or the query on array types that prepares it. The adapter can record a text before it sends it, so this SQL does not prove that PostgreSQL received it. A local error before execution after a successful Describe, such as a failure to serialize a bound parameter, reports the SQL described by PostgreSQL. When the adapter recorded none, as when execution refuses the capture first, `onError` receives the compiled SQL. The public hook parameters and intent have the same meaning as for ordinary queries. Ordinary query hooks continue to report the compiled SQL.

In the parameters of a statement that reads a binding, the rows of the binding are one JSON text, such as `[{"c0":"1","c1":"Ada"}]`: `c0` is the first column of the binding. A cell is the text that PostgreSQL returned, or `null`. For a native array it is a list: the text and the binary form, both in base64, and the encoding.

A mutation supplying such a binding runs as a data-modifying CTE. The adapter reports the original mutation command. The hook's `affectedRows` counts rows returned by the CTE. PostgreSQL rewrite rules can make this count differ from the original command's affected count. PostgreSQL rejects captured mutations with conditional rules, `DO ALSO` rules, or `INSTEAD` rules that expand to multiple statements, and the NQL program rolls back.

The program also rolls back if the binding cannot prove the replayed array value. When PostgreSQL can transmit the public result, the proof error names the binding and column. Arrays of `date`, `timestamp` and `timestamptz` follow the same proof: outside the ISO `DateStyle`, a program that changes `TimeZone` between the two statements can be refused. For a present array, the binary proof requires the same client encoding when produced and checked. A SQL NULL array can cross an encoding change when its native record and type match. An ordered snapshot that takes row locks at the same SELECT level is refused because PostgreSQL can change a returned sort value while waiting for the lock.

The proof adds one private output target. A producer already at PostgreSQL's 1,664-target limit fails. A snapshot can also need private targets to preserve its order. PostgreSQL reports exceeding its target limit for a projection with an anonymous output.

The producer reads PostgreSQL's native type metadata once per statement. Capture and replay proof work grow with the number of array columns. In a PostgreSQL 18.7 fixture with 898 native array columns, the additional work was about 1 ms per array column. The table shows median end-to-end NQL program durations in milliseconds over five paired runs on the same server and inputs.

| Array columns | Snapshot without proof | Snapshot with proof | RETURNING without proof | RETURNING with proof |
|---:|---:|---:|---:|---:|
| 1 | 13 | 24 | 8 | 22 |
| 4 | 16 | 28 | 9 | 23 |
| 16 | 15 | 37 | 9 | 27 |
| 64 | 17 | 90 | 13 | 77 |
| 898 | 380 | 1264 | 308 | 1120 |

```typescript
const { createHookManager } = await import('@dbsp/core');

const __nqlHookDb = schema({
  users: {
    id: { type: 'integer', primaryKey: true },
    name: 'string',
    email: 'string',
  },
} as const);

const __nqlHookAdapter = createPgCompileOnlyAdapter() as unknown as NonNullable<
  Parameters<typeof createOrm>[0]['adapter']
>;
__nqlHookAdapter.executeWithMeta = async () => ({ rows: [{ id: 1 }], rowCount: 1 });
Object.defineProperty(__nqlHookAdapter, 'connectionAvailability', {
  value: { status: 'available' },
  configurable: true,
});

const __nqlHookEvents: string[] = [];
const __nqlHooks = createHookManager()
  .beforeMutation((ctx) => {
    __nqlHookEvents.push(`before:${ctx.operation}:${ctx.table}`);
    return ctx;
  })
  .afterMutation((ctx, rows) => {
    __nqlHookEvents.push(`after:${ctx.operation}:${ctx.table}:${rows.length}`);
    return rows;
  });

const __nqlHookOrm = createOrm({
  schema: __nqlHookDb,
  adapter: __nqlHookAdapter,
  hooks: __nqlHooks,
});

const __nqlHookDump = __nqlHookOrm.nql<unknown>`
  insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id
`.dump();

if (__nqlHookEvents.length !== 0 || !__nqlHookDump.sql.includes('INSERT INTO users')) {
  throw new Error('NQL mutation dump should compile without firing hooks');
}

const __nqlHookRows = await __nqlHookOrm.nql<{ id: number }>`
  insert into users set name = ${'Alice'}, email = ${'alice@example.com'} | select id
`.all();

if (
  __nqlHookRows.length !== 1 ||
  __nqlHookEvents.join(',') !== 'before:insert:users,after:insert:users:1'
) {
  throw new Error('NQL mutation hooks did not run as expected');
}
```

### Lifecycle order

For materializing SELECT terminals (`all()`, `first()`, `exists()`, NQL `run()`), hooks fire in this order, once per read statement. Aggregate methods, including `count()`, are builder modifiers materialized by one of those terminals:

1. ORM `beforeQuery` hooks (in registration order — FIFO)
2. PostgreSQL executes the query
3. ORM `observeAfterQuery` observers (in reverse registration order — LIFO; return values ignored)
4. ORM `afterQuery` transformers (in reverse registration order — LIFO, middleware semantics)

For mutations, replace `beforeQuery`/`afterQuery` with `beforeMutation`/`afterMutation`; `observeAfterMutation` likewise runs before the transformers. Before-hooks are FIFO and each after phase is LIFO.

`stream()` does not materialize a result and never runs observers or transformers.

A propagated `beforeQuery` exception or a refused fixed-read return stops the hook chain before the statement executes. After a successful execution, observers run before the `afterQuery` hooks. A propagated `afterQuery` exception skips the remaining transformers. When `onHookError` returns `'continue'` for a callback exception, the next hook runs.

### Pattern: soft-delete default WHERE filter

A soft-delete rule must hold on every read: declare it as a default filter (below). A `beforeQuery` hook can narrow only the reads it may change, so it suits an adjustment that may be skipped on the others. This hook adds `deletedAt IS NULL` to the reads of `posts` it may change, keeping the caller's own condition:

```typescript
// doctest: skip — requires real PostgreSQL connection
import { and, createHookManager, createOrm, isNull, schema } from '@dbsp/core';
import { createPgAdapter } from '@dbsp/adapter-pgsql';

const db = schema({
  posts: { id: 'integer', title: 'string', deletedAt: 'timestamp' },
} as const);

const hooks = createHookManager()
  .beforeQuery((ctx) => {
    // A CTE read, a set operation, an NQL read with bindings or an NQL
    // program step cannot be changed: leave it as it is.
    if (ctx.fixed) return ctx;
    if (ctx.table !== 'posts') return ctx;
    const received = ctx.intent.where;
    const notDeleted = isNull('deletedAt');
    return {
      ...ctx,
      intent: {
        ...ctx.intent,
        where: received === undefined ? notDeleted : and(received, notDeleted),
      },
    };
  });

const orm = createOrm({ schema: db, adapter: createPgAdapter(pool), hooks });
```

> **Note:** `schema()` accepts `defaultFilters` as its third argument. A default filter is a helper-built condition over its table’s own range. Self-qualified columns are allowed; anything reaching another range, including a self-relation, is refused. Structurally marked aggregate expressions and aggregate modifiers (FILTER, ORDER BY, DISTINCT) are refused at schema() construction. A generic fn('count', ...) is not identifiable as an aggregate without catalog information and is left to PostgreSQL. Context-only expression leaves are refused. Filters apply to every table scan of a read. Opt out with a builder’s `withoutDefaultFilters()` or `orm.withoutDefaultFilters()`. Raw SQL and mutation targets are unfiltered. [NQL insert and upsert](../nql/#orm-default-filters) apply the default filter of an unambiguous physical source within PostgreSQL's bind limit. Reads introduced by NQL mutation conditions, including relation predicates and subqueries, are unfiltered. A supplied read builder retains its own filter policy. Many-to-many junction tables (#787), in NQL, pseudo-column projections, binding relation-column projections and relation reads from projected CTEs refuse applicable filters by table and query path. Fluent reads under a CTE (`withCte`, `recursive`) plan each declared table's filter and leave the CTE unfiltered. Recursive walks filter the anchor, the scans its `start.where` reaches and the recursive step, excluding filtered nodes and their subtrees. Set-operation leaves and fluent CTE bodies retain their builder’s filter policy. NQL binding bodies, CTE bodies and set-operation leaves apply the same filters:
>
> ```typescript
> import { isNull, schema } from '@dbsp/core';
>
> const db = schema(
>   { posts: { id: 'integer', title: 'string', deletedAt: 'timestamp' } } as const,
>   undefined,
>   { defaultFilters: { posts: isNull('deletedAt') } },
> );
> ```

### Pattern: best-effort mutation telemetry

Use `observeAfterMutation` for best-effort mutation telemetry:

```typescript
// doctest: skip — requires real PostgreSQL connection
import { createHookManager } from '@dbsp/core';

const hooks = createHookManager()
  .observeAfterMutation(async (ctx, _results) => {
    if (ctx.operation === 'update' || ctx.operation === 'delete') {
      // Fire-and-forget — don't await to avoid slowing the main path
      auditLogger.log({
        table: ctx.table,
        operation: ctx.operation,
        affectedRows: ctx.affectedRows,
        at: new Date(),
      }).catch(console.error);
    }
});
```

> **Warning:** this is not an audit log. Observers run after statement execution but before a surrounding transaction commits, and the fire-and-forget call can fail or be lost. There is no commit notification hook. For an audit trail, use a database trigger or transactional outbox.

### Composability and ordering

`before*` hooks run in **registration order (FIFO)**. `observeAfter*` observers and `after*` transformers each run in **reverse registration order (LIFO)**; observers run before transformers and their return values are ignored. Observer failures are reported to `onObserverError` when configured (or to `console.error` otherwise) and never change the operation outcome. Each transformer in its chain receives the output of the previous transformer:

```typescript
// doctest: skip — illustrative chaining; hookA/hookB/hookC are user-defined functions
const hooks = createHookManager()
  .beforeQuery(hookA)  // receives original ctx, returns ctx1 (runs first)
  .beforeQuery(hookB)  // receives ctx1, returns ctx2
  .beforeQuery(hookC); // receives ctx2 (runs last before query)
// afterQuery hooks fire in reverse: hookC → hookB → hookA
```

If a hook returns `undefined`, the previous context or results are forwarded, including `beforeMutation` edits to `data`. After an accepted return on a read with `ctx.fixed`, the next `beforeQuery` hook receives the read's original context with the returned `correlationId`. Each ORM uses a frozen copy of the manager's hooks. Registering a hook on the unfrozen manager after `createOrm()` creates a new manager. Adding a hook to a manager frozen with `.freeze()` throws `HookManager is frozen — hooks cannot be added after ORM creation. Register all hooks before passing to createOrm().`

## Authored intent and execution authority

`PlanReport` is inspectable, but `adapter.compile()` requires a report planned by this loaded copy of dbsp (`plan()`, the ORM or NQL). Serialized, spread, and hand-built reports refuse at entry before lowering, even for plain-column queries. Authority is held in a module-local WeakSet in `@dbsp/types`; reports issued by another loaded copy refuse too. Plan the query with this loaded copy. The same check applies to the `plan` of an NQL bundle passed to `adapter.compile()`. The planner retains authored `intent` and supplies resolved execution metadata; issued reports with missing or mismatched execution joins still refuse with `InvalidResolvedJoinsError`.
