# Connectors Context

> Type: **Infrastructure**
> Package: `packages/connectors`

## Subdomains Covered

- Tool Connectivity

## Business Scope and Purpose

Owns the connector model and clients for Linear and GitHub (then Notion, PostHog, Stripe): configuration, explicit operation lists, reconciliation rules.

## Relationships Between Bounded Context and Sub Domains

- **Tool Connectivity** — connector registry and clients

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| execution | contract | low | High | balanced | contract | contract tests expected |
| integrity | contract | low | Medium | balanced | contract | contract tests expected |

## Integration Patterns

- Anti-corruption: each tool API is wrapped; GraphQL query vs mutation decided from the body.
- The GitHub App provider mints separate repository-scoped read, issue-write and Contents-only mount grants. It keeps grants in memory and refreshes on use when at most five minutes remain. [ADR-014](../adr/adr-014-github-app-installation-tokens.md)

## Data Ownership

- Persisted through `ConnectorsStore` (`packages/shared/src/storage/connectors.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- connector registry, operation lists (keys stay in the service environment).
- GitHub App credentials and installation grants stay outside persisted connector state.

## Team Alignment

- Single developer with coding agents; package `packages/connectors`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Connector | Configuration of one external tool |
| Operation list | Explicit allowed reads and writes; everything else is rejected |

## Quality Attributes

- Reliability: unknown operations rejected; a new tool is a new connector.

## Encapsulated Knowledge

Tool API details, idempotency per tool.

## Change Vectors

New tools, API changes, key rotation.
