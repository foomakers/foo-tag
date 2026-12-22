# Telegram Context

> Type: **Infrastructure**
> Package: `packages/telegram`

## Subdomains Covered

- Telegram Messaging

## Business Scope and Purpose

Transport only, like [Slack](./slack.md): owns the Bot API connection and token, persists updates before advancing the polling offset, maps updates to the channel ports, renders HTML, chunks at 4096 characters, sends files, throttles progress. Holds no conversation rules — session, collaboration and execution are unchanged.

## Relationships Between Bounded Context and Sub Domains

- **Telegram Messaging** — inbound updates (`getUpdates`) and outbound publishing (`sendMessage`, `editMessageText`, `sendDocument`, `answerCallbackQuery`, `setMessageReaction`)

### Cross-Context Relationship Assessment

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| shared (channel ports) | contract | low | Low | balanced | contract | implements `ConversationPublisher`, `QuestionPublisher`, `ResultPublisher`; produces `ChannelMessage`/`ChannelChange`/`ChannelAnswer` |

## Integration Patterns

- Anti-corruption: no Telegram type leaves the package ([ADR-008](../adr/adr-008-channel-ports.md)); a boundary test forbids the core importing `@learnn/telegram`.
- Conversation key: workspace `telegram`, channel = chat id, thread = forum topic id, else the root message id of the reply chain (a message → thread table records user and bot messages). Author id = Telegram user id; allowlist and admins are seeded per chat from config.
- Transport: long polling, no public endpoint. Each update is stored in `telegram_updates` before the offset (`telegram_state`) moves; unprocessed updates replay on restart. Webhook belongs to epic #129 step 4.
- Privacy mode stays on: the bot receives only mentions, replies to its messages and commands.

## Data Ownership

Own tables: `telegram_updates`, `telegram_state`, `telegram_message_threads`, `telegram_questions`. No table of another context is read or migrated.

- Persisted through `TelegramStore` (`packages/shared/src/storage/telegram.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).

## Team Alignment

- Single developer with coding agents; package `packages/telegram`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Update | Raw Bot API update stored before the offset advances |
| Chain root | Message id that identifies a reply-chain conversation |
| Bot identity | `TELEGRAM_BOT_NAME` (username) and `TELEGRAM_BOT_USER_ID` |

## Quality Attributes

- Security: the token never appears in logs, errors or request URLs that are logged.
- Reliability: an update is accepted only once stored; 429 `retry_after` is honoured as `retryAt`.

## Encapsulated Knowledge

Bot API shapes and limits (4096 characters, callback data 64 bytes, ~20 messages/min per group), allowed reaction emoji, privacy mode.

## Change Vectors

Bot API changes, webhook delivery (Lambda), group → supergroup migration (chat id changes).
