# Slack Context

> Type: **Infrastructure**
> Package: `packages/slack`

## Subdomains Covered

- Slack Messaging

## Business Scope and Purpose

Transport only: owns the Slack connection and tokens, persists events before ack, applies rate limits, renders Block Kit, uploads files, detects mentions of the configured bot identity. Holds no conversation rules.

## Relationships Between Bounded Context and Sub Domains

- **Slack Messaging** — inbound events and outbound publishing

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| collaboration | contract | low | Low | balanced | contract | contract tests expected |

## Integration Patterns

- Anti-corruption: Slack payloads are translated at the boundary; no Slack types leave the package. The adapter implements the channel ports in `packages/shared` ([ADR-008](../adr/adr-008-channel-ports.md)): it maps raw events to `ChannelMessage`/`ChannelChange`/`ChannelAnswer` (bot/self, notes and non-actionable mentions filtered, mention removed) and renders `ConversationPublisher`, `QuestionPublisher` and `ResultPublisher` output (Block Kit, limits, uploads).

## Data Ownership

- Persisted through `SlackStore` (`packages/shared/src/storage/slack.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- Tokens come from the environment or from the console, which stores them as secrets ([ADL](../../decision-log/2026-12-24-guided-setup-state.md)). This package owns the app manifest (scopes, events, Request URL) and the token check; the connection rules are in `packages/collaboration`.
- The raw event log preserves [edits and deletions](../../decision-log/2026-12-12-slack-input-delivery.md) before handler acknowledgement and tracks completion separately for retries.

## Team Alignment

- Single developer with coding agents; package `packages/slack`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Event | Raw Slack event registered before ack |
| Bot identity | Name and mention handle, configured or read from Slack with `auth.test` |
| Manifest | Prefilled definition of the Slack app: scopes, events, Request URL |

## Quality Attributes

- Performance: ack within the protocol limit.
- Reliability: an input is accepted only once registered.

## Encapsulated Knowledge

Slack API shapes, scopes, pagination, edit/delete semantics.

## Change Vectors

Slack API changes, scopes, bot rename.
