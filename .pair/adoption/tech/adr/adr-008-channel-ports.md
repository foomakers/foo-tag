# ADR: Channel ports — the core talks to a channel-neutral interface

## Status

Accepted

## Date

2026-12-21

## Context

- `session`, `collaboration` and `execution` imported `@learnn/slack` for event, publisher, question and result types, and parsed Slack mention markup and Slack-specific escaping themselves.
- Epic #129 moves the service toward another chat client (one adapter) and toward Lambda + DynamoDB. Adding a client must not touch the core.
- ADR-001 (modular monolith, apps depend on packages) and ADR-004 (provider abstraction behind one interface) set the pattern.

## Options Considered

### Option 1: Keep Slack types in the core

- **Pros**: no change.
- **Cons**: a second client forks the core; infra choices leak into business contexts.

### Option 2: Neutral ports owned by `packages/shared`, Slack as anti-corruption adapter

- **Description**: `shared/channel.ts` defines inbound neutral events and outbound publisher ports; `packages/slack` maps to and implements them; `apps/service` is the only place that wires the adapter.
- **Pros**: core has no adapter dependency; an in-memory adapter proves the ports; a boundary test keeps it so.
- **Cons**: one mapping layer; neutral field names stay close to Slack's shapes (see Decision).

## Decision

Option 2.

- **Inbound**: `ChannelMessage`, `ChannelChange`, `ChannelAnswer`. The adapter persists before ack, filters bot/self messages, notes and non-actionable mentions, removes the bot mention, and resolves addressing. The core receives text without client markup.
- **Outbound**: `ConversationPublisher` (reply, reaction), `QuestionPublisher`, `ResultPublisher`, all in `shared`. They carry semantic content (text, question, options, files). Block Kit, length limits and upload mechanics stay in the adapter. A publish failure is an error from the port; its operator text is channel-neutral.
- **Conversation key**: (workspace, channel, thread), opaque strings. Slack maps `team_id`/`channel_id`/`thread_ts` 1:1; field names `teamId`/`channelId`/`threadTs`/`ts` are kept so stored rows need no migration.
- **Retry semantics**: persist-before-ack, dedup and refusal retry stay in the adapter ([input delivery](../../decision-log/2026-12-12-slack-input-delivery.md), [delivery semantics](../../decision-log/2026-10-28-slack-delivery-semantics.md)).
- **Enforcement**: a boundary test (`packages/shared/src/__tests__/core-channel-boundary.test.ts`) fails when a core package depends on, imports or names the adapter.
- **Second implementation**: `InMemoryChannel` in `session` test utils runs mention, thread reply and skill command without Slack.
- **Direction**: the next steps (epic #129) add one more adapter and move the service to Lambda + DynamoDB behind these ports; neither is part of this decision's delivery.

## Consequences

### Benefits

- Core packages no longer depend on `@learnn/slack`; `apps/service` composes.
- Tests for core behavior use neutral fakes; end-to-end tests over the Slack adapter live in `apps/service`.

### Trade-offs and Limitations

- Outgoing text carries channel-neutral markers (`packages/shared/src/markup.ts`): invisible format characters (U+2060–U+2064) wrap untrusted text, mentions and links; marker characters are stripped from every marked value so input cannot forge or close a marker. Core only emits markers; the adapter renders them (`toMrkdwn` escapes `& < >` in untrusted text). Unmarked text passes through unchanged (rows stored before markers). Surfaces outside the chat client use `plainText`.
- Queued inputs stored before this change may still contain the bot mention markup; they are delivered as stored.
- `config.slack` (bot token, bot user id, bot name) remains in `shared` config: it is the composition-root schema (env keys, admin-cli probes); renaming it touches every consumer. Core reads only bot name and id from it. Rename to a neutral `channel` key is deferred to the second-adapter step (#129).

## Adoption Impact

- `adoption/tech/architecture.md`: channel ports.
- `adoption/tech/boundedcontext/slack.md`: adapter responsibilities.
