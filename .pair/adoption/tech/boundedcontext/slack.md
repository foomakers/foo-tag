# Slack Context

> Type: **Infrastructure**
> Package: `packages/slack`

## Subdomains Covered

- Slack Messaging

## Business Scope and Purpose

Owns the Slack connection and tokens: events persisted before ack, allowlist per channel, rate limits, publishing, configurable bot identity.

## Relationships Between Bounded Context and Sub Domains

- **Slack Messaging** — inbound events and outbound publishing

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| session | contract | low | Low | balanced | contract | contract tests expected |

## Integration Patterns

- Anti-corruption: Slack payloads are translated at the boundary; no Slack types leave the package.

## Data Ownership

- raw event log.

## Team Alignment

- Single developer with coding agents; package `packages/slack`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Event | Raw Slack event registered before ack |
| Allowlist | Slack user IDs allowed per channel |
| Bot identity | Configured name and mention handle |

## Quality Attributes

- Performance: ack within the protocol limit.
- Reliability: an input is accepted only once registered.

## Encapsulated Knowledge

Slack API shapes, scopes, pagination, edit/delete semantics.

## Change Vectors

Slack API changes, scopes, bot rename.
