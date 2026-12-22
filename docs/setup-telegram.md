# Telegram setup

Telegram runs next to Slack or instead of it: each adapter starts when its config is present. A config with Telegram only needs no Slack credentials.

## 1. Create the bot

1. In Telegram, talk to [@BotFather](https://t.me/BotFather) → `/newbot`; keep the token.
2. **Keep privacy mode on** (the default; `/setprivacy` → Enable). The bot then receives only mentions, replies to its messages and commands — all LearnnTag needs.
3. Add the bot to the group. In a forum group, each topic is one conversation.

## 2. Configure the service

Set in the service env file (on the host: the SSM SecureString `/learnn-tag/<provider>/env`):

```text
TELEGRAM_BOT_TOKEN=<token from BotFather>
TELEGRAM_BOT_USER_ID=<numeric id: the token's part before the colon>
TELEGRAM_BOT_NAME=<bot username without @>
```

Bind the group in `LEARNN_TAG_CHANNELS` (chat id is negative, e.g. `-1001234567890`; seeds are numeric Telegram user ids):

```json
[{"channelId":"-1001234567890","repo":"org/repo","allowlist":["123456"],"admins":["123456"]}]
```

The token never leaves the env file and is redacted from logs.

## 3. Use it

Mention the bot (`@name run <skill>: ...`) or reply to one of its messages. It answers in the same reply chain, or in the same topic. Questions appear as inline buttons; only allowlisted users can answer (others get an alert). An unbound chat or a user not on the allowlist starts no job.

## Limits

- Message **deletion is not supported**: the Bot API does not deliver it. Edits are.
- A reply to a non-bot message that does not mention the bot is not delivered under privacy mode and is ignored.
- **Group → supergroup migration** changes the chat id: the service logs it; update the binding's `channelId`.
- Reactions: only Telegram's allowed emoji; others are skipped silently.
- **Bot name in texts**: with Slack and Telegram both configured, help/error texts use the Slack bot name (`config.channel`); Telegram chats may show the wrong handle. Known limitation (F2).
- Out of scope: private chats, WhatsApp, webhook delivery.

## Manual live check (not automated)

1. Start the service with Telegram config; confirm `getUpdates` polling in the logs (no token in any line).
2. Mention the bot from an allowlisted account → reply in the same chain.
3. From a non-allowlisted account → no job. In an unbound group → silence.
4. `run <skill>:` → acknowledgement (👀), progress edits, an inline-button question, the final text and any files.
