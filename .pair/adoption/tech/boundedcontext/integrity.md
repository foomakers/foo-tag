# Integrity Context

> Type: **Supporting**
> Package: `packages/integrity`

## Subdomains Covered

- External Operations Integrity

## Business Scope and Purpose

Owns the record of every external effect and the ability to recover: operations table, uncertain-state reconciliation, result save with manifest, replication and restore.

## Relationships Between Bounded Context and Sub Domains

- **External Operations Integrity** — operations, reconciliation, manifest, backup/restore

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| session | contract | low | Medium | balanced | contract | contract tests expected |
| execution | contract | low | High | balanced | contract | contract tests expected |
| connectors | contract | low | Low | balanced | contract (idempotency, lookups) | contract tests expected |

## Integration Patterns

- Async public API used by session and execution.
- Call key: `planCall` finds the row of an identical Connector write, or records a new one, atomically on both stores. The Connector gateway owns the key and the repeat rules.
- Litestream replication is an external process.

## Data Ownership

- Persisted through `IntegrityStore` (`packages/shared/src/storage/integrity.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- operations, manifests, replication state.

## Team Alignment

- Single developer with coding agents; package `packages/integrity`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Operation | Intent of an external effect recorded before the call |
| Uncertain | Operation sent without confirmed result |
| Manifest | Verified description of a saved run |

## Quality Attributes

- Reliability: no silent loss or duplication; restore on an empty host measured.

## Encapsulated Knowledge

Reconciliation and recovery rules.

## Change Vectors

New connectors, retention, storage provider.
