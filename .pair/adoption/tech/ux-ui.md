# 🎨 UX/UI

## Purpose

This document defines the **validated user experience and interface design decisions** for the project. It serves as the authoritative specification for all UX/UI patterns, design systems, and user interaction principles that have been proposed by AI and validated by the development team during the **Customer-Facing Iterations** phase outlined in the [way-of-working.md](../../knowledge/way-of-working.md).

**Who modifies this:** Development team with AI assistance (🤖🤝👨‍💻) during Epic breakdown and User Story refinement  
**When:** During customer-facing iterations, user story creation, and UX validation sessions  
**Authority:** All user interface implementations must follow these adopted standards

## Interface

- Chat is where work happens: the thread is the session with the sandbox. Operators use the `agent` CLI.
- The web console (`apps/console`) is for settings, never a second chat ([ADR-015](./adr/adr-015-web-console-and-identity.md)). Company members sign in with Google. Italian copy, no i18n, desktop layout.
- The console uses only `packages/brand` tokens and components; a missing primitive is added there. Navigation follows the approved frames (`docs/mockups`) and shows only delivered pages.

## Channels

The console page **Canali**. The table keeps the columns of the approved frame; dialog and access section are states of it.

- **+ Collega canale**, org admins only: a dialog with client and channel ID. **Verifica nome** shows the name found, then **Conferma collegamento** links. Changing client or ID asks for the name again. A refusal states its reason in the dialog.
- A new link opens its panel with an empty list.
- **Accessi**, in the panel of a channel: **Amministratori** (read-only, changed on Utenti e ruoli) and **Utenti ammessi**, added by chat user ID and removed. The name shows next to the ID when the user linked an account.
- Without the role the same content is read-only, with no controls. The server refuses any change on its own.

![A channel just linked: no admins, an empty list of allowed users and the field to add one](../../../apps/website/public/images/console/channel-linked.png)

## Setup

The page **Setup** (`/setup`), org admins only, follows the [approved frames](https://github.com/foomakers/foo-tag/blob/3073fb15fbee2af522ab3acf193fa89f2a5e3418/docs/mockups/setup.html). It is their home while a step is missing; every other page stays reachable.

- Two steps, chat then provider. It opens at the first missing one, in any browser; nothing records progress.
- A refusal is said at its field, with what stays in use. Tokens and keys are never shown again.
- When both are done it becomes a summary, where the tokens can be replaced.
- Any other role reads who can complete it.

![Setup, Slack step with synthetic data](../../../apps/website/public/images/console/setup-slack.png)

## GitHub App

The page **Connectors → GitHub App** (`/connectors/github-app`), org admins only, follows the [approved frame](https://github.com/foomakers/foo-tag/blob/7d40063adc173d629cbeb81c7d55201d4e7fbc46/docs/design/github-app-177/README.md). It is about repositories; company tools stay in the GitHub Connector.

- **Connectors** opens with a summary of it: status, active source, App ID, verified repositories.
- Source and App first, then one result per repository, then how to install. **Verificato** appears only after GitHub gave both grants; no answer is **Sconosciuto**, never an error of the repository.
- Replacing and removing are states of the page, not dialogs. A refusal says what stays in use. The key field is always empty: nothing of a saved key is shown.

![GitHub App page with synthetic data: one repository verified, one blocked and one unknown, beside the installation guide](../../../apps/website/public/images/console/github-app.png)

## Plugins

The page **Plugins e Agents** (`/plugins`), org admins only, follows the [approved frame](../../../docs/mockups/plugins.png). Marketplace rules follow [ADR-023](./adr/adr-023-plugins-second-skill-source.md).

- The table shows source and pinned commit. One card per plugin: state, number of skills, channels. Skills left out and unsupported plugins are said on their card.
- Three dialogs, states of the page: add, activation (off, all, chosen channels), update.
- **Aggiorna** only compares. Plugins that go off come first, and **Fissa** names the commit it pins. Editing the commit hides **Fissa** until the next comparison.
- Any other role reads who can use the page.

![Plugins e Agents with synthetic data: one marketplace and four plugins, one of them not supported](../../../apps/website/public/images/console/plugins.png)

### Installed agents

The **Agents installati** table follows [ADR-024](./adr/adr-024-agents-plugin-model.md). Org admins see pi as the active default and can install, retry or turn off Claude Code. A failed build shows the failed step. During installation **Aggiorna** refreshes the build state.

**Ambienti** offers only active Docker agents, plus Managed Agents. When a Docker agent becomes unavailable, its saved environments remain visible with an error. The admin can repair an environment or reinstall the agent. See the [screens and steps](../../../docs/runbook-deploy.md#coding-agents).

## Dashboard

The console home (`/`, and `/dashboard` while [setup](#setup) takes its place). Read-only: no control changes anything. It loads once; reload the page to refresh.

| Card                   | Shows                                                                          | Who sees it                                                                              |
| ---------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Summary                | Service status, active threads, month cost, errors of the last 24 hours        | Everyone signed in; threads and thread errors as below                                   |
| Lavoro nei thread      | Threads running, queued or blocked: client, sandbox, repository, last activity | Org admins: all. Members and channel admins: threads they started or wrote to the bot in |
| Spesa per provider     | USD of the current Europe/Rome month, with a bar only against a cap            | Everyone signed in                                                                       |
| Avvisi                 | Provider caps at 80% or reached, unavailable Connectors, day limits            | Everyone signed in                                                                       |
| Avvisi, about a thread | Blocked runs, failed or uncertain writes of the last 24 hours                  | As the thread. Unknown thread: org admins only                                           |

- **Degradato** names what does not answer: Slack, Telegram or the storage.
- A read that fails marks its own card "Non disponibile"; the other cards render. Unavailable spend is never shown as zero.
- An account with no linked chat user sees how to link it, not an empty list. No work, no spend and no alerts each have their own text.
- Work comes before costs. Primitives: Stat, Meter, Table, Badge, Card, Callout ([BRAND.md](../../../packages/brand/BRAND.md)).

![Dashboard of an org admin: every active thread, month spend per provider and alerts](../../../apps/website/public/images/console/dashboard.png)
![The same moment seen by a member: only the thread they took part in, same costs](../../../apps/website/public/images/console/dashboard-member.png)

## Repositories

Rules: [ADL](../decision-log/2026-12-24-channel-repositories.md).

- **Canali**: the table lists the allowed repositories, the default marked with `*`. The panel edits them as one `owner/name` per line (brand `TextArea`) plus a select for the optional default. A repository taken off the list stops being the default. Read-only for members.
- **Tune**: the `Repo` select offers the channel default, `nessuno` and each allowed repository; hidden when the channel has none. Once the sandbox exists it moves to the locked panel below.
- A refused repository keeps what was typed, says that nothing changed and links the GitHub App installation when that is the fix.
- **Thread**: naming a repository needs no command. The bot confirms it, announces a default, proposes with **Use it** / **No**, or asks with the allowed list. Every refusal lists what is allowed or how to fix it.

![Canali: allowed repositories with the default marked, and the panel that edits them](../../../apps/website/public/images/console/channel-edit.png)

## Tune once a sandbox exists

Rules: [ADR-021](./adr/adr-021-sandbox-start-from-environment.md). Primitives: Card, Badge, Select (disabled: muted text and border).

- The panel **Sandbox creata**, labelled **Bloccato**, lists the fixed values as disabled selects and says to open a new thread for others.
- Managed Agents: repository, environment, model and effort. pi and Claude Code lock the repository and environment. Model and effort stay in the form and apply from the next run.
- A page opened before the sandbox started gets the fixed values in the refusal. Nothing is saved.

![Tune on Managed Agents: repository, environment, model and effort are locked](../../../apps/website/public/images/console/tune-managed.png)
![Tune on pi: repository and environment are locked, model and effort are not](../../../apps/website/public/images/console/tune-pi.png)

## Sandbox between requests

Rules: [ADR-025](./adr/adr-025-sandbox-outlives-its-run.md). Primitives: TextField (numeric), Card.

- **Ambienti**: each card says when its sandbox stops: `Spegnimento dopo 30 minuti`, `Spegnimento a fine run` for 0 or Claude Code, `Spegnimento automatico` for Managed Agents. The form has **Auto-stop (minuti)** for pi, 0–240; for Managed Agents **Auto-stop** is disabled and says `automatico`. A refused value stays in the field with the allowed range.
- **Thread**: the progress message of a run starts with `Session resumed, with its files and history.` or ``New sandbox at commit `<sha>`. Earlier changes that were not saved are not in it.`` The line stays above output and result. A thread's first sandbox and a pi sandbox that is still there show none. An automatic stop posts nothing.

![Ambienti: when the sandbox of each environment stops, and the auto-stop field of a pi environment](../../../apps/website/public/images/console/environments.png)

## Commands

Commands are deterministic, handled by code (never by the model), and in **English**:

| Command | Effect |
| ------- | ------ |
| `run <skill>: <request>` | Start a job with that repository or plugin skill, skipping triage |
| `skills` | List the skills of the thread's repository and of the channel's plugins, the connectors they use, and the plugin skills left out |
| `status` | Phase, sandbox (`none`, `active`, `idle`, `stopped`), blocks, last save, writes made, cost |
| `stop` | Revoke execution and grants, keep inputs, add `manual_stop`. Between runs it only ends the idle sandbox |
| `resume` | Remove `manual_stop` (other blocks stay) |
| `restore <name>` | Any allowlisted member in the original channel can open a fresh sandbox on the patch's repository and base. Refuse an active or idle sandbox, a conflicting repository, an unknown name or an expired patch. Existing blocks stay |
| `redo: <text>` | Stop, save, start a new run with that text as first input |
| `close` | Archive after a verified save (confirmation, permission rechecked on click) |
| `reopen` | Reopen the job with a new generation |
| `model` / `effort` | Show the thread's current value and the allowed ones |
| `model <id>` / `effort <level>` | Set it for the next chat answers and sandboxes of the thread. Refused with the fixed values once a Managed Agents sandbox exists ([ADR-021](./adr/adr-021-sandbox-start-from-environment.md)). An unlisted value is refused and never echoed ([ADR-017](./adr/adr-017-multi-provider-model-access.md)) |
| `model default` / `effort default` | Clear the thread's choice |
| `tune` | Personal signed link to the console's Tune page: model, effort, Connectors, repository and environment of the thread; each change is noted there ([ADL](../decision-log/2026-12-24-tune-link-and-save.md)). Any allowed member, no repository needed |
| `link` | Link the requester's chat user to their Google account: signed console link, then confirmation in the thread ([ADL](../decision-log/2026-12-24-account-link-confirmation.md)). Any allowed member, no repository needed |
| `unlink` | Remove that link after a confirmation in the thread; `link` then starts over |
| `close refusal: <declaration>` | Channel admins only: close the thread's GitHub App refusals with unconfirmed delivery, audited, never resent ([ADL](../decision-log/2026-12-23-github-app-refusal-delivery.md)) |

The other admin-only commands (`unblock`, `budget`, `connectors`) are available from the CLI.

Channel admins use `agent allowlist add|remove` and `agent admin add|remove` with a channel ID and a Slack user ID. The CLI [verifies the operator's Slack identity](../decision-log/2026-12-12-channel-access.md) before each change.

## Messages

- A verified [patch](./adr/adr-027-named-sandbox-patches.md) gets one notice with the exact restore command and UTC expiry. A clean tree stays silent. On failure say “not saved”. Successful restore names the patch and short commit in the progress message. `resume` never applies a patch.

- The bot replies **in the user's language**, Italian by default; command names stay in English.
- In Slack, an authorized mention starts or renews a 24-hour follow window by default. Ordinary replies from any allowlisted member can be checked with up to ten earlier eligible inputs. A useful answer, correction, or suggestion appears once in the thread. Chatter and failed passive checks produce no message, reaction, or progress. Ignore `//` notes and ordinary replies outside the window. Commands and active jobs keep their normal handling.
- One coalesced progress message per run; the final result is published once, with attached files, the tools read and the writes made (with links).
- Honest status: never "done" before a verified save; never a tool write claimed without the tool's confirmation.
- Slack Block Kit: plain text first, buttons as additions; no information carried by emoji alone. Buttons are bound to job, action, expiry and expected state, authorized by Slack user ID.
- The bot name and mention handle are configuration; no message hard-codes a name.

## Accessibility

- WCAG 2.1 AA applies to the web console: contrast and axe checks run in the browser CI job, light and dark.
