# ADR-009 — Storage ports in `shared`, SQLite adapter outside the core

## Status

Accepted (decision taken in story #131; human approval at PR review, risk:red)

## Date

2026-12-21

## Context

Epic #129 moves the host to Lambda + DynamoDB (owner decision, 2026-12-21). Six contexts and both apps call `better-sqlite3` synchronously (~220 `prepare/exec/transaction` sites, ~20 transactions). A second database can be added once only if the core stops depending on the driver. [ADR-001](./adr-001-architecture-pattern.md) rejected mandatory ports everywhere but allows them where a boundary is required; epic #129 requires one. Channel ports (story #130, "ADR-008") set the precedent: ports in `shared`, adapter outside the core, boundary test.

## Options Considered

1. **Ports in `shared/src/storage`, adapter in new `packages/storage-sqlite`** (chosen).
2. Per-context ports, each package owning its interface: forces turbo dependency cycles with test devDependencies on the adapter.
3. A generic transaction / unit-of-work port: DynamoDB has no interactive transactions.

## Decision

- Ports are `Promise`-returning and live in `packages/shared/src/storage/`. Only `packages/storage-sqlite` imports `better-sqlite3`; it holds `MIGRATIONS`, `readIfPresent`, `tableColumns` and the open helpers verbatim. Schema, row ids and Litestream are unchanged; no data migration.
- **Atomicity rule**: no unit-of-work port. Every read-modify-write that is a `db.transaction` today becomes ONE port method whose JSDoc states its guarantee as exactly one of: _conditional write_ (DynamoDB `ConditionExpression`), _idempotent claim_ (of N concurrent callers exactly one wins), or _all-or-nothing write_ of at most 100 items (`TransactWriteItems`). Callers never rely on atomicity across two awaited port calls; refusal writes nothing.
- Ordering of queues (`queued_jobs`, `pending_inputs`) is FIFO by `seq`, kept by the port, never by timestamps.
- `describeStorageContract(factory)` (`@learnn/shared/storage/contract`) asserts outcomes, not SQL, and is reused unchanged by every adapter (#132).
- Core packages use `storage-sqlite` `:memory:` as a devDependency only; apps compose and inject the adapter. A boundary test keeps `better-sqlite3` out of core `package.json` and non-test `src`.
- The admin CLI stays read-only; its snapshot reads become read ports and report `unavailable` on an older schema.

## Consequences

Large sync→async ripple (delivered in three PRs, each keeping behavior unchanged). Port shapes must not leak SQL (rowid, `seq` autoincrement, `datetime('now')`); contract tests guard this. A second adapter (DynamoDB, #132) needs no change in the core.

## Adoption Impact

architecture.md, boundedcontext/{integrity,session,collaboration,execution,connectors,slack}.md.
