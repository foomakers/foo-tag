# Connectors Context

> Type: **Infrastructure**
> Package: `packages/connectors`

## Subdomains Covered

- Tool Connectivity

## Business Scope and Purpose

Owns the Connector model: a Connector is one MCP server with a shared service key, an explicit read list and a write list the admin enables tool by tool. Owns the gateway that calls it, the default catalog (Linear, GitHub, Notion, PostHog, Stripe) and the call audit. Also owns the tracker connectors for Linear and GitHub (backlog, sandbox writes) and their reconciliation rules.

## Relationships Between Bounded Context and Sub Domains

- **Tool Connectivity** — connector registry and clients

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| execution | contract | low | High | balanced | contract | contract tests expected |
| integrity | contract | low | Medium | balanced | contract (gateway → operations ledger) | the gateway declares its ledger port over `IntegrityStore` and never imports `packages/integrity`; contract tests expected |
| session | contract | low | High | balanced | contract (tools offered to a channel, guarded calls) | session declares the executor type and never imports the gateway; the service wires them; contract tests expected |

## Integration Patterns

- Anti-corruption: each tool API is wrapped; GraphQL query vs mutation decided from the body.
- The GitHub App provider mints separate repository-scoped read, issue-write and Contents-only mount grants. It keeps grants in memory and refreshes on use when at most five minutes remain. [ADR-014](../adr/adr-014-github-app-installation-tokens.md)
- GitHub App admin (`github/app-admin.ts`, used by the console API): the pair is authenticated with GitHub, the key stored through the secrets port, then its reference published. Every view checks both grants on each bound repository. [ADR-020](../adr/adr-020-console-managed-github-app.md)
- Connector admin (`admin.ts`, used by the console API): a new key is checked with its server, stored through the secrets port, then saved with tools and channels in one write. The gateway reads definitions on every turn.
- Connector gateway, for the coordinator and both sandbox agents ([ADR-022](../adr/adr-022-connectors-in-sandboxes.md)): channel grant → availability → key → call → audit. MCP results are untrusted, capped and never widen a grant. A write adds the ledger between key and call: `planned` → `in_flight` → call → `succeeded`, `failed` or `uncertain`. The same call is never sent again while `uncertain`, unless the tool is idempotent. [ADR-016](../adr/adr-016-connector-gateway.md)

## Data Ownership

- Persisted through `ConnectorsStore` (`packages/shared/src/storage/connectors.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- connector availability, work queue, Connector call audit (no arguments, bodies or keys). Definitions and channel enabling are configuration (`ConfigStore`).
- keys stay outside the store: in the service environment, or in the secrets service when saved in the console. A definition holds the variable name, or the reference and last 4 characters ([ADR-018](../adr/adr-018-console-managed-secrets.md)).
- GitHub App: the private key stays in the environment or in the secrets service, installation grants in memory. The store holds App ID and key reference, only when saved in the console.

## Team Alignment

- Single developer with coding agents; package `packages/connectors`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Connector | One external tool reached as an MCP server: definition, key reference, read list |
| Tracker connector | Direct client for a repository's issue tracker (Linear, GitHub); not an MCP Connector |
| Operation list | Connector read list ∩ admin-allowed tools; everything else is rejected. Tracker connectors list their reads and writes |
| Enabled | A channel names the Connector id in its binding, or the console saved the channel in the definition, which then replaces the bindings. A channel default ([collaboration](./collaboration.md)) narrows them, never widens |
| Catalog Connector | One of the presets: its tools and their types are ours |
| Custom server | Any other MCP server over HTTPS: its tools count as writes, off, until the admin marks them read |
| GitHub App | The credentials the service reads and writes repositories with; not the GitHub Connector, which offers company tools |
| Repository access | Verified (both grants given), blocked (GitHub says why) or unknown (no answer) |
| Revoked | The server answered HTTP 401; calls stop until a key is accepted, at a service start or when the admin saves a new one |

## Quality Attributes

- Reliability: unknown operations rejected; a new tool is a new connector.

## Encapsulated Knowledge

Tool API details, idempotency per tool.

## Change Vectors

New tools, API changes, key rotation.
