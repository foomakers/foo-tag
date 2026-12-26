# Telegram setup

Telegram runs next to Slack or instead of it: each adapter starts when its config is present. A config with Telegram only needs no Slack credentials.

## 1. Create the bot

1. In Telegram, talk to [@BotFather](https://t.me/BotFather) → `/newbot`; keep the token.
2. **Keep privacy mode on** (the default; `/setprivacy` → Enable). The bot then receives only mentions, replies to its messages and commands — all FooTag needs.
3. Add the bot to the group. In a forum group, each topic is one conversation.

## 2. Configure the service

Set in the service env file (on the host: the SSM SecureString `/foo-tag/<provider>/env`; on the serverless stack: `/foo-tag/serverless/env`, also with the [guided setup](./runbook-deploy.md#712-guided-setup-from-the-console-adl), which connects Slack only):

```text
TELEGRAM_BOT_TOKEN=<token from BotFather>
TELEGRAM_BOT_USER_ID=<numeric id: the token's part before the colon>
TELEGRAM_BOT_NAME=<bot username without @>
```

Bind the group in `FOO_TAG_CHANNELS` (chat id is negative, e.g. `-1001234567890`; seeds are numeric Telegram user ids):

```json
[{"channelId":"-1001234567890","repo":"org/repo","allowlist":["123456"],"admins":["123456"]}]
```

For a chat-only group, omit `repo` from its entry and keep the same access seeds.

```json
[{"channelId":"-1001234567890","allowlist":["123456"],"admins":["123456"]}]
```

On the serverless stack an org admin can link the group from the console instead: **Canali** → **+ Collega canale**, client Telegram, the negative chat ID, **Verifica nome**, **Conferma collegamento**. The bot must already be in the group. The link has no repository and an empty allowlist; add numeric user IDs under **Accessi**. The bot acts there within 60 seconds and each access change applies from the next message ([steps and refusals](./runbook-onboarding.md#link-a-channel-from-the-console)). The host that polls Telegram must use the table of the stack (`STORAGE=dynamodb`). Broadcast channels and private chats cannot be linked.

![Dialog with the name found for a Telegram group](../apps/website/public/images/console/channel-link-telegram.png)

The token never leaves the env file and is redacted from logs.

## 3. Use it

Mention the bot (`@name run <skill>: ...`) or reply to one of its messages. It answers in the same reply chain, or in the same topic. Questions appear as inline buttons; only allowlisted users can answer (others get an alert). The bot stays silent in groups that are not linked. The allowlist still governs access in configured groups. In a chat-only group, general questions get replies without a sandbox or skills. For a backlog question the bot asks which repository to use and explains how to configure one. It waits for an authorized binding, then uses that repository’s tracker rules when you repeat the question. A mixed request also gets its general answer. Removing the entry drops its repository but the group stays linked: to silence it, remove every allowed user and admin.

### Choose the repository

A group can allow [several repositories](./runbook-onboarding.md#several-repositories-in-one-channel). Each reply chain or topic works on one: name it (`owner/name`, or the short name when it is unique), or let the group's default apply, which the bot announces. With neither, the bot may propose one with **Use it** and **No**: the requester or a group admin of the bot answers. Otherwise it asks which one. A repository that is not allowed, or without the GitHub App, is refused with the fix. Once the sandbox exists, another repository needs a new chain.

The backlog follows the tracker that repository declares. If it declares none, the bot asks before it reads or writes, and remembers the answer for that repository only.

### Restore sandbox changes

1. Ask FooTag to edit a test file. When the sandbox is idle, an operator can send `@FooTagBot stop`. A confirmed `close`, an idle timeout or a run limit can also end a sandbox. Wait for a patch name and UTC expiry. A clean workspace produces no patch notice.
2. Copy the command from that notice. In a new topic or reply chain in the **same group**, mention the bot with `restore <name>`. Use your bot's actual username. Any member whose user ID is on the group's allowlist can restore while the repository is allowed.
3. Check the patch name and base commit in the reply. A fresh sandbox now has the edits, new files, deletions and local commits as one diff. Git-ignored files and all `.env*` paths stay out. Nothing is pushed. `resume` lifts a manual stop and never applies a patch.

In this synthetic replay, Ada stops an idle sandbox. Bea restores the patch before expiry. A later attempt is refused.

![Telegram topics showing the patch notice, Bea restoring it at commit d86e3a5 and Ada receiving an expiry refusal](../apps/website/public/images/patches/telegram.png)

- **Patch not found in this channel.** Check the spelling and return to the group that received the notice.
- **This patch has expired.** The default is 30 days. Check the UTC deadline in the original notice.
- **Busy or different repository.** Start a new topic in the same group. If the base is unavailable or the patch conflicts, startup fails and the patch remains until expiry.
- **Changes were not saved.** Ask the operator to [check the archive and the size cap](./runbook-deploy.md#named-sandbox-patches) (5 MB by default). pi retains the workspace for recovery. Managed Agents has no local copy.

### Choose the model and effort

Mention the bot with one of these commands. The choice applies to the next chat answers in that reply chain or topic. Without one, the [channel default](https://tag.foomakers.com/docs/operations/configuration#channel-defaults) applies, then the org default.

| Command | Reply |
| --- | --- |
| `model` / `effort` | The current value, its origin (`thread`, `channel` or `default`) and the allowed values |
| `model <id>` / `effort <level>` | `Saved.` with the new value. An unlisted value gets `Not saved` and the allowed ones |
| `model default` / `effort default` | `Cleared.` with the channel or org default now in use |

Effort is `low`, `medium` or `high`. A model that takes no effort keeps the choice without using it, and the reply says so. If the chosen model is removed from the configuration, the bot refuses questions in that chain and lists the allowed models: no other model answers in its place. The same happens when the channel default is no longer allowed; `model default` does not help there, so pick a model with `model <id>` or ask a channel admin to change the default. Sandbox jobs keep their own model ([#163](https://github.com/foomakers/foo-tag/issues/163)) and subscriptions are separate ([#170](https://github.com/foomakers/foo-tag/issues/170)). [Configure the allowed models](https://tag.foomakers.com/docs/operations/configuration#model-and-budget).

### Link a user to a Google account

Any allowlisted user, for their own Telegram user only. The grants of the group do not change.

1. Send `link` to the bot (`@name link`, or a reply to one of its messages). Open the address it answers with, sign in with Google and choose **Conferma utente chat**.
2. Back in the group, press **Confirm** under the bot's question. Others, admins included, get an alert and nothing changes.
3. To change account, send `unlink` and press **Unlink**; then repeat from step 1. Addresses and questions from before no longer work.

```text
Ada     link
FooTag  Open this link to link your Google account. It works once, for 10 minutes. Then confirm here in the thread.
        (Ada confirms on the console page)
FooTag  Link this chat user to the Google account ada@example.com? Confirm only if it is yours.
        [Confirm] [Cancel]          Ada: Confirm
FooTag  Linked to ada@example.com.

Ada     unlink
FooTag  Unlink this chat user from the Google account ada@example.com?
        [Unlink] [Cancel]           Ada: Unlink
FooTag  Unlinked. Send `link` to link a Google account again.
```

Requirements:

- the console is deployed and `LINK_SIGNING_KEY` is set ([runbook §7.3](./runbook-deploy.md));
- the host that polls Telegram has the same `LINK_SIGNING_KEY` and `CONSOLE_URL`, and uses the table of `FooTag-serverless` (`STORAGE=dynamodb`, see "Storage selection" in the runbook): the console reads and the host writes the same links;
- the `/foo-tag/serverless/env` parameter also carries the `TELEGRAM_*` keys and the group's binding: the worker posts the question, the host receives the answer.

Unverified against live Telegram and AWS.

### Tune a thread from a page

`tune` changes the model, the effort, the Connectors, the repository and the environment of one reply chain or topic from the console. Any allowlisted user can use it.

1. Send `tune` to the bot (`@name tune`, or a reply to one of its messages). It answers with a personal link for that chain, valid for 10 minutes and usable more than once.
2. Open it and sign in with Google. A user not linked yet is sent to the account link above first; after **Confirm** in the group, open the Tune link again.
3. Choose the values and press **Salva**. The bot notes in the chain who changed what, for everyone there. The change applies from the next answer.

![Tune page: model on the org default, effort high, repository example-org/api, the linear Connector and the environment Managed Agents set for this thread, and the Salva button](../apps/website/public/images/console/tune.png)

The label next to a field says where its value comes from: **Thread**, then **Canale** (channel), then **Org**. Only allowed models and Connectors enabled for the group are offered. A model that takes no effort keeps the choice without using it, and the page and the note say so. Saves are applied in the order they were sent, and one that changes nothing posts no note.

- **Repository**: **Repo** offers the allowed ones, the default and **nessuno**, which leaves the chain without a repository. It is locked once the sandbox exists, with the environment; on Managed Agents model and effort too.
- **Clear a choice**: pick **Default (…)**, or tick **Usa il default** for the Connectors, then save. The chain follows the default again.
- **Expired link**: the page shows no settings and nothing changes. The same goes for another person's link, another Google account, or a user removed from the allowlist, which is checked again on every open and save. Send `tune` for a new link.

![Tune page for an expired link: it says to write tune in the chat for a new one and shows no settings](../apps/website/public/images/console/tune-refused.png)

```text
Ada     tune
FooTag  Open Tune to change the model, effort, Connectors and repository of this thread. The link is yours only and works for 10 minutes.
        (Ada sets effort back to the default, then saves)
FooTag  @Ada changed the settings of this thread:
        Effort: `high` → `medium` (default)
```

The requirements of the account link apply here too. Unverified against live Telegram and AWS.

## Limits

- Message **deletion is not supported**: the Bot API does not deliver it. Edits are.
- A reply to a non-bot message that does not mention the bot is not delivered under privacy mode and is ignored.
- **Group → supergroup migration** changes the chat id: the service logs it; update the binding's `channelId`, or link the new ID from the console.
- Reactions: only Telegram's allowed emoji; others are skipped silently.
- **Bot name in texts**: with Slack and Telegram both configured, help/error texts use the Slack bot name (`config.channel`); Telegram chats may show the wrong handle. Known limitation (F2).
- Out of scope: private chats, WhatsApp, webhook delivery.

## Manual live check (not automated)

1. Start the service with Telegram config; confirm `getUpdates` polling in the logs (no token in any line).
2. Mention the bot from an allowlisted account → reply in the same chain.
3. From a non-allowlisted account → no job. In a group that is not linked → silence.
4. In a chat-only group, ask a general question, then ask what is on the backlog. Expect an answer, then a repository question, both in the same chain. No sandbox starts.
5. In a repo-bound group, `run <skill>:` → acknowledgement (👀), progress edits, an inline-button question, the final text and any files.
