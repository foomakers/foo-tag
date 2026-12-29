# Collaboration Context

> Type: **Core**
> Package: `packages/collaboration`

## Subdomains Covered

- Channel Collaboration

## Business Scope and Purpose

Owns the collaborative conversation on Slack: the repositories a channel allows and channel configuration, per-channel allowlist, thread inputs from several people (ordering, `//` notes, edits and deletions), command parsing (`model` and `effort` included), per-thread model and effort settings, questions with buttons, progress and result presentation. Speaks Slack only through the `slack` package; hands repository work to `session`.

Also owns who may enter the web console: Google sign-in rules, console users and sessions ([ADR-015](../adr/adr-015-web-console-and-identity.md)). Signing in grants no role.

Also owns the link between a chat user and a Google account: signed tokens, the two confirmations, unlink ([ADL](../../decision-log/2026-12-24-account-link-confirmation.md)). Linking grants no role.

Also owns console roles ([ADL](../../decision-log/2026-12-24-org-admin-and-roles.md)): member (any signed-in account, tunes the threads of the channels that allow its chat user), channel admin (the admin grant of the linked chat user, also that channel's defaults), org admin (a grant on the Google account: everything, roles included). `can` is the one permission guard, evaluated on the stores at every request.

Also owns linking and channel access from the console ([ADL](../../decision-log/2026-12-24-link-channels-from-console.md)). An org admin links a Slack channel or Telegram group where the bot is a member, after seeing its name: a binding with no repository and an empty allowlist. Org admins and the channel's admins change the allowlist by chat user id, with the role checked in the write; every signed-in account reads it. `bindingReader` is the one channel gate: stored bindings, cached 60 seconds, closed when the store cannot be read. There is no unlink.

Also owns channel defaults: per linked channel, an optional model, effort, Connector list and environment. Only that channel's admins and org admins change them, checked with `can` right before the write; every signed-in account reads them. Per field and per answer: thread override, channel default, org default. `Default org` clears a field; without a Connector list every Connector enabled for the channel applies, an empty list means none, and a default only narrows the enabled ones. `session` and `connectors` apply them, nothing is copied to a thread.

Also owns which repository a thread works on ([ADL](../../decision-log/2026-12-24-channel-repositories.md)): the channel's allowed list and optional default, saved like its other defaults and read on every request; then, per thread, the locked one, the one named in the message, the thread's choice (`nessuno` included), the default. The model may only propose an allowed one, confirmed by the requester or a channel admin. A legacy `repo` reads as a list of one, also the default. `session` locks the repository once the sandbox exists. The tracker question and its answer belong to a repository, not to a channel.

Also owns the dashboard read model of the console and its thread visibility: org admins see every thread, everyone else those where their linked chat user wrote to the bot ([ADL](../../decision-log/2026-12-24-dashboard-running-work.md)). It reads the other contexts only through the storage ports.

Also owns Tune ([ADL](../../decision-log/2026-12-24-tune-link-and-save.md)): a member changes one thread's model, effort, Connectors, repository and environment from a signed link bound to that thread and to them. The channel allowlist decides, on open, on save and when the worker applies the save. Each field takes the first level with a value: thread, channel, org. The bot notes who changed what. Once a sandbox exists, a save that changes what it fixed is refused with the fixed values ([ADR-021](../adr/adr-021-sandbox-start-from-environment.md)); so are `model` and `effort`.

Also owns environments as settings ([ADR-019](../adr/adr-019-environments.md)): org admins create and edit them and choose the org default, everyone signed in reads them. The effective environment takes the first level with a choice: thread, channel, org. An invalid choice is reported and never falls back.

Parses `restore <name>` for allowlisted Slack and Telegram users in the saving channel. Formats the verified name and UTC expiry or a failed-save notice. Confirms the restored name and short commit only after startup. See [ADR-027](../adr/adr-027-named-sandbox-patches.md).

## Relationships Between Bounded Context and Sub Domains

- **Channel Collaboration** — conversation rules, channel configuration, questions and presentation

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| slack | contract | low | Low | balanced | contract (inbound events, publisher, Block Kit) | contract tests expected |
| session | contract | low | High | balanced | contract (submit input/command, results, questions) | contract tests expected; both Core — narrow API |
| slack, telegram (`ChannelLookup`) | contract | low | Low | balanced | contract (name and membership of a channel) | port in `shared`, adapters injected |
| execution | contract | low | Medium | balanced | contract (repository of a thread, skills list) | contract tests expected |

## Integration Patterns

- Inbound Slack events arrive from `slack` already persisted; outbound messages, buttons and files go through `slack`.
- Repository work (triage outcome "needs a job") is handed to `session`; results and questions come back for presentation.

## Data Ownership

- Persisted through `CollaborationStore` (`packages/shared/src/storage/collaboration.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- Channel bindings and configuration, channel allowlists, thread inputs, questions and button bindings.
- Channel defaults (one strict, non-secret item per channel, never written by the config seed), through `ConfigStore` (`packages/shared/src/storage/config.ts`; [ADR-009](../adr/adr-009-storage-ports.md), [ADR-010](../adr/adr-010-dynamodb-storage-adapter.md)). Each change logs one line: actor, channel, field names, never values.
- Environments and the org default (strict, non-secret items, seeded once from the configuration), through `ConfigStore`. Each change logs actor and environment id, never values.
- Console users (keyed by Google `sub`) and console sessions (token hash, user, expiry), through `CollaborationStore.consoleIdentity`.
- Identity links (chat user ↔ Google account per workspace, generation) and redeemed link tokens until they expire, through `CollaborationStore.identityLinks`.
- Org admins (Google account ids) and the seeded emails not used yet, through `CollaborationStore.orgRoles`.
- Thread settings (the thread's overrides of model, effort, Connectors and environment, its repository, and the locks of its sandbox: repository, agent and what that agent fixes), through `CollaborationStore.threadSettings`. An absent field follows the default; an empty repository is none.
- [Queued replies](../../decision-log/2026-12-12-slack-input-delivery.md) reference the registered input. Its author can edit or remove it until delivery. A later deletion revokes the retained row.

## Team Alignment

- Single developer with coding agents; package `packages/collaboration`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Channel | Slack channel or Telegram group the bot acts in, with a list of allowed repositories, empty for chat only |
| Link | Stored binding of a channel, made in the console or declared in the environment |
| Allowed repository | `owner/name` a channel's threads may work on; saved only if the GitHub App reaches it |
| Default repository | The allowed repository a thread uses when nobody named one; optional |
| Thread repository | The one repository of a thread: named, confirmed, chosen in Tune or the default; locked once its sandbox exists |
| Conversation | Slack thread: team_id + channel_id + root_ts |
| Input | An authorized user's message in a conversation, registered before ack |
| Note | A `//` message between people, never passed to the model |
| Question | Persistent clarification request with buttons, bound to job, action, expiry |
| Console user | Company member recorded at the first Google sign-in to the console |
| Console session | Server-side proof of a sign-in, ends at sign-out or after 8 hours |
| Identity link | One chat user and one Google account of the same workspace, each confirmed by its owner |
| Org admin | Google account that owns every setting and role; one always remains |
| Channel admin | Chat user with the admin grant of a channel, given in chat, by the CLI or by an org admin |
| Thread override | A thread's own model, effort, Connector selection, repository or environment; choosing the default clears it |
| Sandbox lock | What the created sandbox fixes for the life of its thread: repository and environment, on Managed Agents model and effort too |
| Channel default | Model, effort or Connector list a channel's answers use unless the thread overrides it |
| Default org | A channel field with no default: the org default applies, for Connectors every enabled one |
| Effective environment | The environment of a thread: its own choice, else the channel's, else the org default |
| Generation | Count of a chat user's unlinks; tokens and confirmations of an earlier one are void |

## Quality Attributes

- Performance: reaction p95 <= 3 s; first progress p95 <= 15 s.
- Reliability: an input is accepted only once registered; duplicates collapse to one input.
- Security: commands and buttons authorized by Slack user ID, never by name or text. Console access requires a verified Google account of the company domain, checked server-side. An identity link needs both the Google account's and the chat user's confirmation; channel admins cannot answer for them.

## Encapsulated Knowledge

Conversation rules (ordering, deduplication, edit/delete semantics), command grammar, button authorization and expiry, console sign-in and session rules, identity link rules, roles and their permissions, Tune access and settings resolution, repository and environment resolution.

## Change Vectors

New commands, collaboration rules, presentation formats, new chat frontends.
