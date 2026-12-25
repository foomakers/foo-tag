# Runbook: onboard a repo (`learnn-com/learnn`)

Reusable for other repos (e.g. `learnn-com/website`, #48): append one binding (channel ID, repo)
and set the Linear team key. Binding is pure config (PRD rule 10); nothing hard-codes a name.

> **Verifica live rinviata**: i passi marcati **PENDING** non sono eseguiti in questa consegna.
> Il maintainer li verifica in pre-release.

## 1. Binding (config)

Per-channel binding, isolated from other channels (#40). Set in the service `.env`
(git-ignored; see [runbook-deploy.md](runbook-deploy.md) § Host preparation). **Append** to the
existing `FOO_TAG_CHANNELS` JSON array, keeping current bindings; do not use the legacy
`FOO_TAG_CHANNEL_ID`/`FOO_TAG_REPO` (at most one binding; ignored when `FOO_TAG_CHANNELS` is set):

```dotenv
FOO_TAG_CHANNELS=[...existing, {"channelId":"<id of #learnn-channel>","repo":"learnn-com/learnn","tracker":"linear","admins":["<admin Slack member IDs>"],"allowlist":["<user Slack member IDs>"]}]
LINEAR_API_TOKEN=<Linear API token>
LINEAR_TEAM_KEY=<Linear team key>
GITHUB_APP_ID=<numeric app id>
GITHUB_APP_PRIVATE_KEY='<PEM with \n for line breaks>'
COMMAND_ALLOWLIST=<IDs allowed run/stop/resume>
```

- `allowlist` optional. `LINEAR_API_TOKEN` and `LINEAR_TEAM_KEY` are required once any binding uses Linear; config
  fails otherwise. `LINEAR_TEAM_KEY` filters backlog reads of repositories that declare no team.
- **Backlog reads and refinement writes follow the thread's repository.** `trackerRouting`
  (`apps/service/src/tracker-route.ts`) order: declaration in that repository → `tracker` of the binding whose `repo`
  it is, then `FOO_TAG_TRACKER` → the answer remembered for that repository → question in thread, before any backlog
  operation. An answer never serves another repository of the channel. For reads only, a binding's own `repo` that
  declares nothing falls back to GitHub, the documented default. A failed checkout skips the configured tracker and
  this fallback: only that repository's remembered answer or the question decides. The refinement team key comes from the declaration
  (`declaredLinearTeam`), not `LINEAR_TEAM_KEY`.
- Tracker: Linear (#43). Results land on the Linear issue with the Slack thread link (#44, #45).
- Empty allowlist denies everyone except admins. Re-running the seed is idempotent: the first
  nonempty seed initializes the channel once; later changes go through `agent allowlist|admin`
  (README § Channel access).

### Several repositories in one channel

`repo` reads as one allowed repository that is also the default. On the serverless stack, a channel admin or an org admin
keeps the list on the console page **Canali**: **Repo ammessi**, one `owner/name` per line, and an optional **Repo di
default**. Others only read it. It applies from the next message, without a restart or a new `FOO_TAG_CHANNELS`, and from
then on replaces `repo`. An empty list makes the channel chat only. A single host has no console: its channels keep the one
`repo` of their entry.

![Console page “Canali”: channel #eng allows example-org/web, marked as the default, and example-org/api; its panel shows the list, one per line, and the default](../apps/website/public/images/console/channel-edit.png)

Each added repository is checked: without the GitHub App (§ 2) nothing is saved and the page links the installation. The
check runs again when a thread uses the repository.

![The same page after adding example-org/docs: “La GitHub App non è installata su example-org/docs”, with a link to the App installations](../apps/website/public/images/console/channel-refused.png)

Two repositories, no default, as a check:

| In the thread | Expected |
| --- | --- |
| `use example-org/api` | The bot confirms the repository |
| `fix the login redirect` in a new thread | It proposes a repository with **Use it** / **No**, or asks which one. No sandbox starts before the answer |
| `use example-org/secret` | Refused, with the allowed ones |
| `list open issues in example-org/web`, then the same for `example-org/api` in a new thread | Each reads the tracker its own repository declares. One that declares none is asked about first |
| Any other repository after the sandbox started | Refused: a new thread is needed |

The requester or a channel admin answers the proposal. **Tune** picks another allowed repository, or **nessuno** to skip the
default, until the sandbox exists.

### Chat-only channel

Add a channel entry without `repo` and keep existing entries in the array.

```json
[
  {"channelId":"<chat channel id>","admins":["<admin member id>"],"allowlist":["<member id>"]}
]
```

Use the same admins and allowlist. Mention the bot from an allowed account and ask how to start a team workshop. The reply stays in the thread and uses no sandbox. Follow up with “What is on the backlog?” The bot asks which repository to use. An admin can add a repository, on the page **Canali** or as `repo` in the entry. Repeat the question once it is configured and the repository’s tracker rules apply. Until then, general chat continues and repository work and skills wait. Removing the entry drops its repository but the channel stays linked: to silence it, remove every allowed user and admin.

![Local output from agent init and agent doctor listing C_CHAT_ONLY as “(no repository)” with simulated connectivity checks](../apps/website/public/images/chat-only/onboarding.png)

### Link a channel from the console

Serverless stack only ([ADL](../.pair/adoption/decision-log/2026-12-24-link-channels-from-console.md)). An org admin links; org admins and the channel's admins manage access. **Unverified**: live Slack and Telegram, real AWS.

1. Slack: add the bot scopes `channels:read` and `groups:read` to the app and reinstall it. Telegram: nothing to add; the `TELEGRAM_*` keys must be in `/foo-tag/serverless/env`.
2. Add the bot to the channel (`/invite @FooTag`) or group.
3. `ConsoleUrl/canali` → **+ Collega canale**: client, channel ID (`<channel id>`, or the negative ID of a Telegram group), **Verifica nome**, check the name, **Conferma collegamento**. The link has no repository and an empty allowlist. The bot acts there within 60 seconds, no restart.
4. **Accessi** → type a chat user ID (`<member id>`, digits only on Telegram) → **Aggiungi alla lista**. It applies from the next message, and so does **Rimuovi**.
5. Channel admin is given on **Utenti e ruoli**. Admins keep access even off the list.

![Dialog with the name found for a Slack channel](../apps/website/public/images/console/channel-link.png)
![The channel just linked: no admins and an empty list of allowed users](../apps/website/public/images/console/channel-linked.png)

Everyone else signed in reads the page and changes nothing:

![A linked channel opened by a member, read-only](../apps/website/public/images/console/channel-read.png)

| Refusal | Action |
| --- | --- |
| ID non valido per questo client | Copy the ID, not the name |
| Canale non trovato | Check the ID; Slack hides a private channel until the bot is invited |
| Il bot non è nel canale | Invite the bot |
| All’app del bot manca un permesso | Add the named scope, reinstall the app |
| Il client non risponde | Retry, then check the bot token |
| Questo canale è già collegato | Open it from the list |

- No unlink: remove every allowed user and admin to silence a channel.
- A restart or the seed never undoes a link or an access change. Rolling back the routes leaves links working.
- Owner check: link, add a user, ask there → answer. Remove the user, ask again → refused.

### Connectors

Let a channel read company tools, with or without a repository. Put the definition, the key and the channel entry in the service environment (the SSM parameter on Lambda) and restart:

```dotenv
FOO_TAG_CONNECTORS='[{"id":"linear","preset":"linear","keyRef":"LINEAR_MCP_KEY","allowTools":["ListIssues","SearchEntities"]}]'
LINEAR_MCP_KEY=<read-only Linear API key>
FOO_TAG_CHANNELS='[{"channelId":"<chat channel id>","admins":["<admin member id>"],"allowlist":["<member id>"],"connectors":["linear"]}]'
```

1. Create a read-only key in the tool, scoped to what every member of the channel may see.
2. Check the start log: `connector enabled`, or `connector not enabled` with the reason.
3. From an allowed account ask “Which issues are open in ENG?”.

| What you see | Audit outcome | Meaning | Action |
| --- | --- | --- | --- |
| Answer with data | `ok` | Granted read | none |
| The bot says the tool is not available | `rejected-grant` | Denied: tool or Connector not granted to this channel. The key was not read | add the tool to `allowTools` (read) or `enabledWrites` (write), or the id to `connectors` |
| The bot says the Connector is revoked | `upstream-error` once, then `rejected-no-key` | The tool answered HTTP 401: calls stop for every channel | replace the key, restart |
| The bot says no key is configured | `rejected-no-key` | `keyRef` names an unset variable | set it, restart |
| The bot says the Connector failed | `upstream-error` | Timeout (10 s) or upstream error | retry; check the tool's status |

Writes are off until an admin lists them in `enabledWrites` ([example](../README.md#enable-a-write)); the key then needs write access. The audit adds `uncertain` (sent, answer lost) and `not-sent` (repeat of a recorded write, or no ledger). [Resolve an uncertain write](runbook-deploy.md#uncertain-connector-writes).

To disable a Connector remove its id from the channel entry and restart. The issue tracker is separate: `tracker`, `LINEAR_API_TOKEN` and the GitHub App keep serving backlog questions and skills.

### Required in `learnn-com/learnn` (adoption)

`.pair/adoption/tech/way-of-working.md`, under `## Project Management`, a line:

```md
- Linear is adopted for project management, team `KEY`
```

Without it, the bot asks for the tracker of `learnn-com/learnn` in the thread before it writes (smoke step 4). Startup conflict check
(binding vs declaration) reads the service cwd declaration, not `learnn-com/learnn`.

## 2. GitHub App (least privilege)

1. As an organization owner, open **Settings → Developer settings → GitHub Apps → New GitHub App**.
   Register a private App for the organization and turn off webhooks. Under repository permissions,
   set **Contents** to **Read-only** and **Issues** to **Read and write**. GitHub adds Metadata read.
   [Registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
2. From the App settings, select **Install App → Only select repositories**, then select
   `learnn-com/learnn`. Add other repositories before a channel allows them. [Installing your own GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app)
3. Copy the numeric App ID and generate a private key. Set the two App variables in the service
   `.env` or the AWS SSM env parameter and restart. Keep the PEM in the service secret configuration.
   On the serverless stack an org admin can enter them [in the console](#github-app-from-the-console)
   instead, with no restart.

The service mints one-repository grants for reads, issue writes and mounts. The Managed Agents
mount grant carries Contents read. Issue writes use a separate grant. The service refreshes grants
on use when five minutes or less remain.

For legacy mode, unset **both** App variables, restore `GITHUB_TOKEN`, `GITHUB_ISSUES_WRITE_TOKEN`
and `ANTHROPIC_GITHUB_READ_TOKEN` as applicable, and restart. The App configuration takes precedence
over all three legacy tokens. The runner bootstrap `clone-token` keeps its existing purpose.

### GitHub App from the console

Serverless stack only, org admins only ([ADR-020](../.pair/adoption/tech/adr/adr-020-console-managed-github-app.md)). **Unverified**: real AWS and a live GitHub App; exercised with a simulated GitHub that checks the App's signature.

Active credentials: console, else environment, else the legacy tokens. This page is about repositories; company tools stay in the GitHub Connector.

![GitHub App page with synthetic data: App “Atlante Demo”, source Console, one repository verified, one blocked and one unknown, and the installation guide](../apps/website/public/images/console/github-app.png)

**Configure**

1. Register the App as in steps 1–2 above and generate a private key.
2. `ConsoleUrl/connectors` → **Gestisci GitHub App** → **Configura in console**.
3. Enter the numeric App ID and paste the whole `.pem` file. **Salva e verifica**. GitHub confirms the pair before anything is stored; no repository access is needed to save.
4. Read the result of each repository a channel is bound to or may use. Within 60 seconds new work uses only these credentials. Work already running can finish with the previous ones.

**Fix access**

| Result | Meaning | Action |
| --- | --- | --- |
| Verificato | GitHub gave both grants: Contents and Issues read, Issues write | none |
| Bloccato, "Aggiungi il repository…" | The App is not installed there | **Installa su GitHub**, pick the organization and only the repositories to bind |
| Bloccato, "…sospesa" | The installation is suspended | Reactivate it in the organization's GitHub settings |
| Bloccato, "Mancano permessi…" | A permission is missing, or its request was not accepted | Set Contents read and Issues read/write on the App, then accept the request on the installation |
| Sconosciuto | GitHub did not answer | Wait, then **Riprova** |

An organization owner can install the App; a repository admin can if the organization's policy allows it. Otherwise GitHub sends the owner a request ([installation rights](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party)). Back on the page, **Riprova**: access counts only once it says **Verificato**.

**When a save is refused**, the previous credentials stay in use:

![Form after a refused replacement: App ID and key do not match, and the active configuration is unchanged](../apps/website/public/images/console/github-app-refused.png)

| Message | Action |
| --- | --- |
| App ID e chiave non corrispondono | Use a key generated for that App ID and not deleted on GitHub |
| GitHub non ha risposto | Retry; check [GitHub status](https://www.githubstatus.com/) |
| Salvataggio non riuscito | Retry, then read the console log ([deploy runbook §7.10](runbook-deploy.md#710-github-app-from-the-console-adr-020)) |
| Incolla l’intera chiave privata RSA… | Paste the file from `-----BEGIN` to `-----END`, both included |

**Rotate**

1. On GitHub generate a second private key. Keep the first.
2. **Sostituisci credenziali**: same App ID, new key. The page says "Chiave sostituita. App ID invariato."
3. Check the repositories, wait 60 seconds and for running jobs, then delete the first key on GitHub.

**Roll back**

1. **Rimuovi** → **Conferma rimozione**. The environment App answers again, or the legacy tokens if there is none. The environment and the installation on GitHub do not change.
2. Check source and repositories on the page. Then delete the removed key on GitHub.

**"Credenziali da sostituire"**: the active key cannot be read, or GitHub no longer accepts it. New repository work is refused, with no fallback, until you replace or remove the credentials.

## 3. Verify

```bash
agent init     # config, slack, binding, connectors, storage, sandbox → exit 0
agent doctor   # config, database, migrations, binding, slack, connectors, storage → exit 0
```

In App mode, both commands report one connector result per bound repository. They read the environment only: for an App saved in the console use its page. Each installed repo
should pass, and an inaccessible repo should report the cause and installation link. Fix any
reported failure and re-run.

Both commands exit 0 when their checks pass and show `channel -> (no repository)` for a chat-only entry. A failure names the failing surface and returns a non-zero exit code.

### GitHub unreachable

When the App grant cannot be checked because GitHub is unreachable, the bot replies that the request
was not started or queued and asks the member to resend it. Nothing is resumed automatically.

### Interrupted GitHub App refusal delivery

The [owner's delivery policy](../.pair/adoption/decision-log/2026-12-23-github-app-refusal-delivery.md)
permits automatic retry after confirmed non-delivery. Slack Socket Mode and Telegram keep the
confirmed-unsent refusal's retry tied to the original request and thread even if a later FIFO read
fails. The SQS worker can recover that refusal on replay of the original request. An interruption
after claiming an attempt can leave delivery uncertain. The case stays open until an admin closes it;
avoid resending based on a missing message, timeout or expired claim. The refused
request starts zero jobs.

`agent status` lists these cases under `uncertain App refusals`, with channel, thread, event and
claim time. It reads the SQLite store. At startup the service also logs a `repository_notice.uncertain`
warning with the same fields, on SQLite and DynamoDB. A case claimed seconds ago can be a delivery
still in progress. Open the thread to see whether the reply arrived.

To close a case, as a channel admin (`agent admin add`, or the channel's `admins` seed):

1. Open the listed thread and check whether the refusal reply is there. If it is missing, tell the
   requester yourself: closing never resends it.
2. Mention the bot in that thread with what you verified:
   `@FooTag close refusal: reply missing, told the requester in person`.
3. The bot replies `Closed 1 unconfirmed refusal, not resent.` The command closes every uncertain
   refusal in the thread, and `agent status` stops listing them.

Closing is final. It stores who, when and the declaration on the refused input:
`repository_notice_closed_by`, `repository_notice_closed_at` and `repository_notice_declaration` in the
SQLite `inputs` table; `repositoryNoticeClosedBy`, `repositoryNoticeClosedAt` and
`repositoryNoticeDeclaration` on the DynamoDB item. The command works on Slack and Telegram and does
not need `COMMAND_ALLOWLIST`. `agent op <id> link <external-ref>` covers other recorded operations.

## 4. Verifica live (pre-release)

| #   | Step                                                        | Expected                                   | Status      |
| --- | ----------------------------------------------------------- | ------------------------------------------ | ----------- |
| 0   | Declaration above present in `learnn-com/learnn` default branch | Refinement routes to Linear, no thread question | **PENDING** |
| 1   | Install GitHub App on `learnn-com/learnn` per § 2           | Contents read and Issues read/write on selected repositories | **PENDING** |
| 2   | Seed binding, admins and allowlist in production DB/service | Channel bound, isolated from others        | **PENDING** |
| 3   | `agent init` then `agent doctor` against live Slack/Linear  | Exit 0, all rows OK                        | **PENDING** |
| 4   | Smoke refinement in `#learnn-channel` (no tracker question) | Result on Linear issue with thread link    | **PENDING** |
| 5   | Mention from a non-allowlisted user                         | Refused, no job created                    | **PENDING** |
| 6   | Re-run seed/`agent init`                                    | No duplicate state (idempotent)            | **PENDING** |

### GitHub App owner smoke check

Use a test App, two bound test repositories and a Managed Agents test environment. Install the App
on one repository and leave the other out of the installation. Set a GitHub tracker declaration
and prepare a disposable issue on the installed repository.

1. Set both App variables, unset the three legacy variables and start the service. Run `agent doctor`.
   Compare the pass for the installed repository with the cause and remedy for the other.
2. Ask the bot about code and an issue on the installed repository. Start a Managed Agents run
   that reads the mounted repository at the pinned revision.
3. Refine the disposable issue and confirm the GitHub App applies the update. Confirm the mount
   has Contents read and the issue write uses its own grant.
4. Mention the bot in the channel bound to the inaccessible repository. Confirm one thread reply
   gives the cause and install link and no job starts.
5. Unset both App variables, restore the legacy variables and restart. Repeat the doctor and read
   checks in legacy mode. Record the observed results without credentials or authenticated URLs.

For the opt-in grant contract, set `GITHUB_TEST_APP_ID`, `GITHUB_TEST_APP_PRIVATE_KEY` and
`GITHUB_TEST_APP_REPO` in the test environment. Run
`pnpm --filter @learnn/connectors test src/github/app-token-provider.contract.test.ts`.

## 5. Second repo: `learnn-com/website` (#48)

Same procedure as above, nothing repo-specific in code. Differences:

- Binding (append to `FOO_TAG_CHANNELS`, keep existing ones):

  ```json
  {"channelId":"<id of #website-channel>","repo":"learnn-com/website","tracker":"linear","admins":["<admin Slack member IDs>"],"allowlist":["<pilot user Slack member IDs>"]}
  ```

- Add `learnn-com/website` to the App's selected repositories alongside `learnn-com/learnn`. In legacy mode, the read token needs access to both.
- Tracker declaration (§ 1 "Required in `learnn-com/learnn` (adoption)") goes in **`learnn-com/website`**
  `.pair/adoption/tech/way-of-working.md`. Undeclared → the bot asks in thread, never guesses, and never reuses the answer
  given for `learnn-com/learnn`, even when one channel allows both.
- No second channel needed? Add `learnn-com/website` to the list of `#learnn-channel` instead (§ 1 “Several repositories in
  one channel”).
- Least-privilege checklist (§ 2) applies with repo `learnn-com/website`; GitHub App selected repos = both bound repos, nothing else.
- Isolation: `#website-channel` resolves only to its own allowed repositories; `#learnn-channel` is unaffected.
  Covered by `packages/collaboration/src/__tests__/binding.test.ts` (N bindings) and `packages/shared/src/__tests__/config.test.ts`.
- Idempotent seed / empty-allowlist-denies-all: `packages/collaboration/src/allowlist.test.ts`. Runtime edits via `agent allowlist|admin`.

### Verifica live (pre-release) — `learnn-com/website`

| #   | Step                                                              | Expected                                        | Status      |
| --- | ----------------------------------------------------------------- | ----------------------------------------------- | ----------- |
| 1   | Add `learnn-com/website` to the App installation per § 2          | Contents read and Issues read/write on selected repositories | **PENDING** |
| 2   | Declare tracker in `learnn-com/website` adoption                  | Refinement routes to tracker, no thread question | **PENDING** |
| 3   | Seed `#website-channel` binding, admins, allowlist                | Channel bound, isolated from `#learnn-channel`  | **PENDING** |
| 4   | `agent init` then `agent doctor` against live services            | Exit 0, all rows OK                             | **PENDING** |
| 5   | Smoke refinement in `#website-channel` by allowlisted user        | Issue on tracker with thread link               | **PENDING** |
| 6   | Mention from non-allowlisted user                                 | Refused, no job created                         | **PENDING** |
| 7   | Fold any gap found while following this runbook back into it      | Runbook updated, still reusable                 | **PENDING** |
