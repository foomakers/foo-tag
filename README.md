<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/brand/public/logo-full-dark.svg">
    <img src="packages/brand/public/logo-full-light.svg" alt="FooTag" height="64">
  </picture>
</h1>

> A chat channel (Slack or Telegram) as the collaborative frontend of a sandboxed coding agent.

In a configured Slack or Telegram channel, FooTag can answer in a thread without a repository. A channel can also allow one or more repositories. For repository work, the bot can start a sandbox with a clone and the repository’s skills, running [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent). The team works with the agent in the thread — doing from Slack, together, what one person would do locally (first use case: collaborative story refinement).

**Status:** POC (increment 1), 6-week timebox. See the [PRD](.pair/adoption/product/PRD.md).

## How it works

- **Configured channels** can allow GitHub repositories, with an optional default; each thread works on one ([guide](docs/runbook-onboarding.md#several-repositories-in-one-channel)). The bot stays silent in unknown channels.
- **Mention + triage** — a direct mention starts normal handling. Simple requests get an answer in the thread without a sandbox. Repository work can open a job when a repository is bound.
- **Slack thread following** — in a repository-bound channel, an allowlisted member’s mention starts or renews a 24-hour window. Any allowlisted member’s ordinary replies can be checked against up to ten earlier eligible inputs. The bot posts once in the thread when it can add a useful answer, correction, or suggestion. Chatter, `//` notes, and failed checks get no feedback. Set `SLACK_THREAD_FOLLOW_HOURS` to change the window or `off` to restore author-specific routing.
- **Thread sandboxes** — Code requests can reuse a Claude Managed Agents session or a Docker + pi container. The container has a clone at a fixed commit, no direct network access and no secrets. An org admin can allow outbound traffic through a proxy for pi. Standalone skills get their own sandbox. The agent reaches company tools through the service with the channel’s Connectors.
- **Repository skills** — skills are loaded from the cloned repository (e.g. `.claude/skills`, `.agents/skills`).
- **Storage** — SQLite (default, Litestream replica) or DynamoDB (`STORAGE=dynamodb`); **hosting** — one host or serverless on AWS Lambda.
- **Connectors** — Linear and GitHub (issues, comments) in the POC; the issue tracker is the one the thread's repository declares, else the bot asks.
- **Commands** — `run <skill>: …`, `skills`, `status`, `stop`, `resume`, `redo`, `close`, `reopen`.

## Architecture

```mermaid
flowchart LR
  user([Team in a configured channel]) -- "@bot mention / thread" --> chat[Slack or Telegram]
  admin([Operator]) --> cli[apps/admin-cli]

  subgraph service["FooTag core — apps/service (host process or Lambda)"]
    adapters[channel adapters<br/>slack, telegram<br/>behind neutral ports]
    collab[collaboration<br/>channel↔repo, threads,<br/>commands, questions]
    session[session<br/>triage, jobs, runs, budget]
    execution[execution<br/>workspace + clone,<br/>sandbox lifecycle]
    cproxy[credential proxy]
    mproxy[model proxy]
    connectors[connectors<br/>Linear, GitHub]
    integrity[integrity<br/>operations, manifest,<br/>backup]
    ports[storage ports<br/>async repositories]
  end

  subgraph sandbox["Sandbox per job — no secrets, network by environment rules"]
    pi[docker-pi: pi --mode rpc]
    managed[managed-agents:<br/>Anthropic cloud session]
    ws[/repo clone + repo skills/]
  end

  chat <--> adapters
  adapters <--> collab
  collab <--> session
  session <--> execution
  execution -- start / stop / events --> pi
  execution -- session API --> managed
  pi --- ws
  pi -- unix socket --> cproxy
  pi -- unix socket --> mproxy
  cproxy --> connectors
  connectors --> linear[(Linear)]
  connectors --> github[(GitHub)]
  execution -- clone via GitHub App --> github
  mproxy --> anthropic[(Anthropic API)]
  session -- chat answers --> anthropic
  session -- chat answers --> others[(OpenAI, OpenRouter<br/>optional)]
  cproxy -- writes recorded first --> integrity
  session --> ports
  integrity --> ports
  ports --> sqlite[(SQLite WAL<br/>default)]
  ports --> ddb[(DynamoDB<br/>STORAGE=dynamodb)]
  cli --> collab
  cli --> session
  cli --> integrity
  sqlite -. Litestream .-> s3[(S3-compatible storage<br/>MinIO locally)]
  integrity -. job output + manifest .-> s3
```

Deployment ([infrastructure docs](apps/website/content/docs/operations/infrastructure.mdx)): either one always-on host (Slack over Socket Mode or Telegram polling, SQLite) or the serverless stack below. The CDK synth and the local emulator were exercised; **a deploy to real AWS was not**.

```mermaid
flowchart LR
  slack[Slack] -- HTTPS --> ingress[Ingress Lambda<br/>Function URL, signature check]
  ingress --> fifo[SQS FIFO<br/>group = conversation]
  fifo -. after 3 receives .-> dlq[DLQ]
  fifo --> worker[Worker Lambda<br/>core on DynamoDB]
  worker --> ddb[(DynamoDB)]
  worker --> ssm[SSM SecureString<br/>env]
  worker -- docker-pi jobs --> runq[Runner queue]
  worker -- StartInstances --> runner[On-demand EC2 runner<br/>1 container per job]
  runq --> runner
  runner --> ddb
```

Message flow: the adapter turns a chat event into a `ChannelMessage`; the core persists it, triages it, and either answers or runs the job in a sandbox; results and progress go back to the same thread. On Lambda the ingress queues the event and the worker runs this flow; a long managed-agents run checkpoints in DynamoDB and continues through the queue, capped by `maxRunMinutes` ([ADR-011](.pair/adoption/tech/adr/adr-011-lambda-sqs-fifo-transport.md), [ADR-012](.pair/adoption/tech/adr/adr-012-ec2-runner-docker-pi.md), [ADR-013](.pair/adoption/tech/adr/adr-013-managed-agents-runs-across-invocations.md)).

A docker-pi container reaches nothing but the two proxies through mounted Unix sockets; API keys exist only in the service. Bounded contexts and their relationships: [boundedcontext/](.pair/adoption/tech/boundedcontext/README.md).

## Repository layout

Modular monolith, one package per bounded context ([ADR-001](.pair/adoption/tech/adr/adr-001-architecture-pattern.md)):

| Path | What it contains |
| ---- | ---------------- |
| `apps/service` | Composition root, host daemon, Lambda handlers, docker-pi runner |
| `apps/infra` | AWS CDK app: host stacks and the serverless stack |
| `apps/console` | Web console (Vite, React): static site served by the serverless stack, Google sign-in |
| `apps/admin-cli` | Operator CLI (`agent init`, `status`, `budget`, `doctor`, `allowlist`, `admin`, `restore`) |
| `packages/*` | One package per bounded context (`collaboration`, `session`, `execution`, `integrity`, `connectors`, `shared`), channel adapters (`slack`, `telegram`) and storage adapters (`storage-sqlite`, `storage-dynamodb`) |
| `tools/*` | Shared configs: `@learnn/ts-config`, `@learnn/eslint-config`, `@learnn/prettier-config` |


## AI providers and models

Chat answers can use Anthropic, OpenAI or OpenRouter. `OPENAI_API_KEY` and `OPENROUTER_API_KEY` turn their provider on. `FOO_TAG_PROVIDERS` lists the allowed models with the default model and effort. Without it, `ANTHROPIC_MODEL` is the only model. In a thread, `model` and `effort` show, set or clear the choice for its next answers. Sandbox runs keep using Anthropic. See the [configuration reference](https://tag.foomakers.com/docs/operations/configuration#model-and-budget) and the [deploy runbook](docs/runbook-deploy.md#ai-providers-and-models). On the serverless stack an org admin changes keys, models and caps [from the console](#providers-and-connectors-from-the-console).

## Model budgets

The service checks coordinator requests and Docker pi requests that pass through its model proxy. A Slack event is one coordinator run, and its thread is the job. Managed Agents runs its own model loop outside this proxy. The service refuses to start Managed Agents whenever a run, job or day limit or a monthly `anthropic` cap is configured. Without limits, remote spend remains unmetered.

Run the admin CLI with the service's environment and `DB_PATH`. With `STORAGE=dynamodb`, `agent budget` writes to `DYNAMODB_TABLE` and needs only AWS credentials and `AWS_REGION`. Set a tariff for each model before using it. Missing prices block generation. Use whole micro-dollars per input and output token and whole micro-dollars for limits. One dollar is 1,000,000 micro-dollars.

For capped requests with a positive input price, set `ANTHROPIC_MODEL` to a fixed model ID. [Token counts are estimates](https://platform.claude.com/docs/en/build-with-claude/token-counting). Each limit or cap must cover the model's full [input window](https://platform.claude.com/docs/en/models/overview) at the input rate plus the requested maximum output at the output rate, even for short prompts. Missing or inconsistent model metadata blocks generation. For OpenAI and OpenRouter models the input window is the declared `inputLimit`. Only actual usage is charged. If a provider reports no usage, the checked maximum is charged.

The following values are examples. Replace them with your model prices and spending limits.

```sh
agent budget set-tariff "$ANTHROPIC_MODEL" 3 15
agent budget set-limit run 4000000
agent budget set-limit job 8000000
agent budget set-limit day 20000000
agent budget show
agent budget show "$ANTHROPIC_MODEL"
agent status
```

Omitted limits have no cap. A refusal leaves the balance available for a smaller request. At midnight in Europe/Rome the day total starts over and budget blocks expire. Run and job totals persist. Each proxy lease waits for the previous generation's usage before checking the next request. The coordinator does the same for mentions in one Slack thread. Separate jobs can still spend against the same daily or monthly balance.

### Monthly cap per provider

A cap limits what one provider (`anthropic`, `openai` or `openrouter`) can spend in a calendar month, in whole micro-dollars. Without a cap nothing changes for that provider.

```sh
agent budget set-cap anthropic 50000000
agent budget show
agent status
agent budget unset-cap anthropic
```

`agent budget show` and `agent status` print the month spend next to the cap. Spend is the recorded cost of all the provider's models, from chat answers and Docker pi runs. It counts from the first request after this feature is deployed.

- **Refusal**: a request is refused when the month spend plus its worst case is over the cap. An exact fit is allowed. In chat, the reply names the provider and the reset date. No other provider answers in its place. Run, job and day limits still apply.
- **Alert**: when the spend reaches 80% of the cap, the service stores one alert for that provider and month and logs `budget.cap_alert` as a warning.
- **Reset**: at midnight on the 1st in Europe/Rome the spend starts from 0 and the old month's blocks clear. The daily reset leaves them in place.
- **Changes**: a new or removed cap applies to the next request. A refusal already listed in `agent status` stays there until the month ends.

## Development

Requirements: Node.js >= 22.19 (v24 LTS recommended), pnpm 12.15, Docker (or OrbStack).

```bash
pnpm install
pnpm build
pnpm test
pnpm quality-gate   # ts:check + test + lint + format:check
```

Everything runs on macOS in a `dev` profile with reusable fakes for Slack, Linear, GitHub, Anthropic, Docker and pi — no external account needed. Real integrations are wired at the end of the POC ([development strategy](.pair/adoption/decision-log/2026-10-27-development-strategy.md)).

Tests use Vitest with in-memory SQLite (DynamoDB suites run against DynamoDB Local when `DYNAMODB_ENDPOINT` is set) and hand-written fakes from each package's `src/test-utils/` — no `vi.mock`.

## Chat-only channels

Omit `repo` from a channel entry in `FOO_TAG_CHANNELS`. Keep other entries when adding the example to an existing configuration.

```dotenv
FOO_TAG_CHANNELS='[{"channelId":"<chat channel id>","admins":["<admin member id>"],"allowlist":["<member id>"]}]'
```

Mention the bot from an allowed account and ask a general question. It answers in the thread without a sandbox, repository memory or skills. Budget limits still apply. For a backlog question, the bot asks which repository to use. It waits for an authorized repository and uses that repository’s tracker rules when you repeat the question. If one is unavailable, an admin can add it on the console page **Canali**, or add `repo` to the entry and apply the updated service environment. Mixed requests get an answer to the general part plus the repository question or setup guidance.

Removing the entry drops its repository but the channel stays linked: to silence it, remove every allowed user and admin. The legacy single-channel variables still require `FOO_TAG_REPO`. See the [onboarding guide](docs/runbook-onboarding.md#1-binding-config).

## Connectors

A Connector lets the assistant read one company tool, and write to it where an admin allows, from the channels that enable it. It is an MCP server with a shared service key. Define it once, then name its id in a channel entry:

```dotenv
FOO_TAG_CONNECTORS='[{"id":"linear","preset":"linear","keyRef":"LINEAR_MCP_KEY","allowTools":["ListIssues","SearchEntities"]}]'
LINEAR_MCP_KEY=<read-only Linear API key>
FOO_TAG_CHANNELS='[{"channelId":"<chat channel id>","admins":["<admin member id>"],"allowlist":["<member id>"],"connectors":["linear"]}]'
```

`preset` is `linear`, `github`, `notion`, `posthog` or `stripe`. For another MCP server use `url` (https) and `readTools` instead. `keyRef` is the name of the environment variable holding the key, never the key. `allowTools` narrows the read list; it never enables a write.

Mention the bot from an allowed account and ask “Which issues are open in ENG?”. The reply uses the granted reads only. Everyone allowed in the channel reads what the shared key can read, so give the key the smallest scope. The start log says whether each Connector was enabled, or why not.

Result per preset of the check against its real server, as of 2026-12-24 (tracked in [#180](https://github.com/foomakers/foo-tag/issues/180)):

| Preset | Result |
| --- | --- |
| `linear` | not checked |
| `github` | not checked |
| `notion` | not checked |
| `posthog` | not checked |
| `stripe` | not checked |

A preset whose server accepts only OAuth cannot be enabled with a static key: the start log gives that reason. No preset is marked OAuth only yet.

Remove the id from the channel entry and restart to disable it, or use [the console](#providers-and-connectors-from-the-console). Connectors do not change the [issue tracker](docs/runbook-onboarding.md#connectors) of a repository. Decision: [ADR-016](.pair/adoption/tech/adr/adr-016-connector-gateway.md).

### Enable a write

Writes are off by default. An admin turns on single create or update tools with `enabledWrites`:

```dotenv
FOO_TAG_CONNECTORS='[{"id":"linear","preset":"linear","keyRef":"LINEAR_MCP_KEY","enabledWrites":["CreateIssue"]}]'
LINEAR_MCP_KEY=<Linear API key that can create issues>
```

An enabled write runs **without confirmation** for every allowed member of every channel that lists the Connector. The assistant reads external text, which can ask for a write, so enable only what you would accept unattended. Each write is recorded in `operations` before it leaves. If the answer never arrives, it stays `uncertain`: the reply says so, `agent status` lists it and the same call is not sent again. See [uncertain writes](docs/runbook-deploy.md#uncertain-connector-writes).

| Preset | Writes that can be enabled |
| --- | --- |
| `linear` | `CreateIssue`, `UpdateIssue`, `PostComment`, `CreateDocument`, `UpdateDocument`, `CreateProject`, `UpdateProject` |
| `github` | `issue_write`, `add_issue_comment`, `update_issue_comment`, `create_pull_request`, `update_pull_request` |
| `notion` | `notion-create-pages`, `notion-update-page`, `notion-create-database`, `notion-create-comment` |
| `posthog` | `annotation-create`, `annotations-partial-update`, `dashboard-create`, `dashboard-update`, `insight-create`, `insight-update` |
| `stripe` | none: its only write tool also deletes |

`notion-update-page` refuses `allow_deleting_content`, which would delete child pages and databases.

A server of your own declares them in `writeTools`: `{"name":"create_account","lookup":{"tool":"get_account","args":{"id":"{ref}"}}}`. The lookup confirms a reference only if its answer has it as `id`, `identifier`, `short_id` or `url`. Add `"idempotent":true` only if the server documents that repeating the call has no further effect. To disable a write, remove it from `enabledWrites` and restart.

## Channel access

Before the first start, set `FOO_TAG_ADMINS` for the channel in `FOO_TAG_CHANNEL_ID`. Optionally set `FOO_TAG_ALLOWLIST` for people who only need to use the bot. Both accept comma-separated Slack member IDs.

```dotenv
FOO_TAG_CHANNEL_ID=C0123456789
FOO_TAG_ADMINS=U0123456789
FOO_TAG_ALLOWLIST=U1234567890,W1234567890
```

An empty channel denies everyone. The first nonempty seed initializes that channel once. Include an admin in that seed so someone can manage access. The storage backend (SQLite by default) keeps later changes across restarts, including removals. Admins can use the bot even without a separate allowlist entry.

To change access on the SQLite backend, set `DB_PATH` to the running service's SQLite file. Supply `SLACK_BOT_TOKEN` and your own `SLACK_USER_TOKEN` in the operator shell. Keep the user token out of the service environment. The CLI verifies your Slack identity and requires admin access in the target channel.

```bash
agent allowlist add C0123456789 U2345678901
agent admin add C0123456789 U2345678901
agent admin remove C0123456789 U2345678901
agent allowlist remove C0123456789 U2345678901
```

Changes apply to the next message. Removing admin rights keeps an explicit allowlist entry. Removing the allowlist entry leaves any admin rights intact. Keep at least one admin so you can continue managing access.

The [web console](docs/runbook-deploy.md) of the serverless stack adds roles on top of the same grants:

| Step | What it gives |
| --- | --- |
| Sign in with Google | A console account, listed as member. No access to any channel |
| `link` in the chat | The account counts as that chat user. No new grant |
| Allowlist entry | Use the bot, and permission to tune the threads of that channel only |
| Channel admin | Also the defaults of that channel |
| Org admin | Everything, in every channel. The only role that changes roles |

`FOO_TAG_ORG_ADMINS` names the first org admins by email and is [applied once](docs/runbook-deploy.md#74-org-admins-and-roles-adl). Later changes happen on the console page **Utenti e ruoli**. Tuning a thread starts from `tune` in the chat, so org admins need the allowlist entry for it too.

![Console page "Utenti e ruoli": three synthetic users with chat accounts, role and a control to change it](apps/website/public/images/console/users.png)

On the page **Canali** an org admin links a channel by its ID, with no repository and nobody allowed, and the bot acts there within 60 seconds. Org admins and the channel's admins then change its allowlist by chat user ID, from the next message, without the CLI. Slack needs the bot scopes `channels:read` and `groups:read`. Step by step: [link a channel from the console](docs/runbook-onboarding.md#link-a-channel-from-the-console).

![Channel just linked from the console: no admins and an empty list of allowed users](apps/website/public/images/console/channel-linked.png)

The page **Canali** also sets the default model, effort, Connectors and environment of a channel: its admins and org admins change them, everyone signed in reads them. Each answer uses the thread choice, then the channel default, then the org default. `Default org` clears a field, an empty Connector list means none, and a default never adds a Connector. See [channel defaults](https://tag.foomakers.com/docs/operations/configuration#channel-defaults).

The page **Ambienti** holds the environments: agent, AI provider, model, effort, setup script and non-secret variables. Org admins edit them and pick the org default, a channel admin picks one on **Canali**, an allowed member one per thread in Tune. Thread wins over channel, channel over org. At the first start they are created once from `SANDBOX_PROVIDER`, `SANDBOX_CHANNEL_PROVIDERS` and `ANTHROPIC_MODEL`; later changes to those variables leave them alone. A sandbox starts from its thread's environment and fixes it for that thread; on Managed Agents model and effort too. Without any environment, runs read those variables. See [environments](https://tag.foomakers.com/docs/operations/configuration#environments).

The page **Plugins e Agents** adds shared skills: an org admin pins a GitHub marketplace to a commit and switches its plugins on for all channels or chosen ones. Nothing changes until an admin moves the pin, and a repository skill wins over a plugin skill with the same name. See [skills from plugins](https://tag.foomakers.com/docs/concepts/how-it-works#skills-from-plugins).

The **Dashboard** shows service status, running threads, the month spend per provider and alerts. Org admins see every thread, everyone else the threads they started or wrote to the bot in. See [the dashboard](https://tag.foomakers.com/docs/operations/budgets#dashboard).

A change, revocation included, applies from that person's next request. Channel admin needs a chat user linked on that channel's client. The last org admin cannot be removed, so hand the role over first. Channel admins changed from the console are ordinary grants: they stay valid for chat and CLI if the page is removed.

### Guided setup from the console

Org admins only, on the serverless stack. While Slack or the first AI provider is missing the console opens on **Setup**, at the first missing step: a link creates the Slack app already filled in, then the page checks and stores the tokens and the provider key.

![Setup, Slack step with synthetic data: link that creates the app, token fields and what to do when the Request URL is not verified](apps/website/public/images/console/setup-slack.png)

- A refused token, a missing permission or a failed save changes nothing. Tokens can be replaced, never read back.
- What the console saved wins over the environment. An installation configured by environment, or with Telegram only, has that step complete.
- The service starts without a chat client and refuses Slack requests until it is connected. Sandboxes still need `ANTHROPIC_API_KEY` in the environment.

Details: [guided setup](https://tag.foomakers.com/docs/getting-started/setup#guided-setup), [runbook](docs/runbook-deploy.md#712-guided-setup-from-the-console-adl).

### Providers and Connectors from the console

Org admins only, on the serverless stack. **Provider AI** sets keys, allowed models, the monthly cap in US dollars (empty: no cap) and on/off. **Connectors** sets the service key, tools and channels of each Connector and adds other MCP servers over HTTPS. Changes apply from the next request, with no deploy or restart.

![Console page "Provider AI": synthetic providers with keys shown by their last 4 characters, models, caps and status](apps/website/public/images/console/providers.png)

- A key is checked before it is stored. If it is refused or the service does not answer, nothing changes and the previous key stays in use.
- A stored key is never readable again: the page shows its last 4 characters. Workers use a replaced key within 60 seconds.
- Write tools are off until ticked: see [a denied write](https://tag.foomakers.com/docs/getting-started/walkthrough#3-see-a-write-denied). Nothing can be deleted, only switched off.
- What the console saved wins over the environment.

Details: [configuration](https://tag.foomakers.com/docs/operations/configuration#providers-in-the-console), [runbook](docs/runbook-deploy.md#75-providers-and-connectors-from-the-console-adr-018), [ADR-018](.pair/adoption/tech/adr/adr-018-console-managed-secrets.md).

### GitHub App from the console

Org admins only, on the serverless stack. **Connectors → GitHub App** sets, rotates and removes the App ID and private key that give access to repositories, and shows whether each bound repository is verified, blocked or unknown.

![GitHub App page with synthetic data: one repository verified, one blocked, one unknown, and the installation guide](apps/website/public/images/console/github-app.png)

- Console credentials win over the environment. Removing them brings the environment back.
- New work follows a change within 60 seconds. If the active key cannot be read, repository work stops: there is no fallback.

Details: [runbook](docs/runbook-onboarding.md#github-app-from-the-console), [ADR-020](.pair/adoption/tech/adr/adr-020-console-managed-github-app.md).

## Website

Landing page and docs (en, it, es, de, fr) live in [`apps/website`](apps/website/README.md) (Next.js + Fumadocs, static export to Cloudflare Pages); brand identity in [`packages/brand`](packages/brand/BRAND.md).

## Built with pair

This repository is developed with [pair](https://pair.foomakers.com): AI assistants (pi, Claude Code, Codex) read the same knowledge base and adoption files.

| Path | What it contains |
| ---- | ---------------- |
| `.pair/adoption/product/` | PRD, subdomain catalog |
| `.pair/adoption/tech/` | Architecture, tech stack, infrastructure, UX/UI, way of working, bounded contexts, ADRs, risk matrix, automation |
| `.pair/adoption/decision-log/` | Non-architectural decision records |
| `.pair/knowledge/` | pair knowledge base (guidelines, how-tos, templates) |
| `.claude/skills/` (+ `.agents/skills/`) | pair Agent Skills |
| `AGENTS.md` / `CLAUDE.md` | Agent entry points |

Start a session with `/pair-next`. Backlog: [GitHub Project](https://github.com/orgs/foomakers/projects/6) (Kanban, WIP 2).
