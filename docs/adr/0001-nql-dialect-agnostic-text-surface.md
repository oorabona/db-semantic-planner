# ADR 0001: NQL Dialect-Agnostic Text Surface

Status: canonical

## Context

NQL text is parsed and compiled into semantic query intents before any SQL adapter
emits database-specific text. Some NQL constructs currently map to PostgreSQL
SQL syntax, such as JSON operators, native range operators, `= ANY(:param)`, and
row-level lock clauses.

## Decision

The NQL compiler remains dialect-free. It must not branch on SQL dialects, rewrite
constructs into dialect-specific SQL, or silently drop unsupported constructs.
Dialect-specific text emission belongs to the adapter layer.

The adapter decides when it compiles: it writes the construct, or it refuses it
with a clear error before the statement runs. No flag announces the decision, and
neither core nor the NQL compiler asks for one (#2236).

## Portability Matrix

| NQL construct | PostgreSQL | MySQL 8+ | SQLite 3.38+ |
| --- | --- | --- | --- |
| JSON operators: `->`, `->>`, `@>`, `<@`, `?` | Supported | Not portable as emitted; use JSON functions in a MySQL adapter | `->`, `->>`, `@>` and `?` on a `jsonb` column, in the positions that the adapter writes |
| Range operators: `contains`, `containedBy`, `overlaps` | Supported with native range types | Not supported natively | Not supported natively |
| Array membership: `= ANY(:param)` | Supported with array parameters | Not portable as emitted | A bound list is written as `IN` over `json_each` |
| Row-level lock strengths: `for update`, `for share`, `for no key update`, `for key share` | Supported | Depends on the lock strength; an adapter must decide for each one | `for update` reads under the one writer lock; the others are refused |
| Lock wait policies: `skip locked`, `nowait` | Supported | Depends on the lock strength; an adapter must decide for each one | Accepted with `for update`; no row is locked or skipped |

## Consequences

Adapters may translate a semantic intent into their own SQL surface when they can
preserve semantics. If they cannot, they must throw a clear unsupported-construct
error when they compile the query.
