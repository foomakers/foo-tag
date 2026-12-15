<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/brand/public/logo-full-dark.svg">
    <img src="packages/brand/public/logo-full-light.svg" alt="LearnnTag" height="64">
  </picture>
</h1>

> Slack as the collaborative frontend of a sandboxed coding agent.

LearnnTag binds each Slack channel to a GitHub repository. Mentioning the bot opens a job that, when needed, starts a sandbox with a clone of that repository and its own skills, running [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent). The team works with the agent in the thread — doing from Slack, together, what one person would do locally (first use case: collaborative story refinement).

**Status:** POC (increment 1), 6-week timebox. See the [PRD](.pair/adoption/product/PRD.md).

## How it works

- **Channel per repository** — the admin binds a Slack channel to one GitHub repository.
- **Mention + triage** — the bot acts only when mentioned; simple requests are answered without a sandbox, repository work opens a job and a thread.
- **Sandbox per job** — one Docker container per job with a clone of the repository at a fixed commit, no network, no secrets; the agent reaches company tools only through a credential proxy.
- **Repository skills** — skills are loaded from the cloned repository (e.g. `.claude/skills`, `.agents/skills`).
- **Connectors** — Linear and GitHub (issues, comments) in the POC; the issue tracker is the one the repository declares.
- **Commands** — `run <skill>: …`, `skills`, `status`, `stop`, `resume`, `redo`, `close`, `reopen`.

## Architecture

```mermaid
flowchart LR
  user([Team in a repo channel]) -- "@bot mention / thread" --> slackapi[Slack API<br/>Socket Mode]
  admin([Operator]) --> cli[apps/admin-cli]

  subgraph service["LearnnTag service — one process (apps/service)"]
    slack[slack<br/>Slack transport]
    collab[collaboration<br/>channel↔repo, threads,<br/>commands, questions]
    session[session<br/>triage, jobs, runs, budget]
    execution[execution<br/>workspace + clone,<br/>container lifecycle]
    cproxy[credential proxy]
    mproxy[model proxy]
    connectors[connectors<br/>Linear, GitHub]
    integrity[integrity<br/>operations, manifest,<br/>backup]
    db[(SQLite WAL)]
  end

  subgraph sandbox["Docker container per job — no network, no secrets"]
    pi[pi --mode rpc]
    ws[/repo clone + repo skills/]
  end

  slackapi <--> slack
  slack <--> collab
  collab <--> session
  session <--> execution
  execution -- start / stop / events --> pi
  pi --- ws
  pi -- unix socket --> cproxy
  pi -- unix socket --> mproxy
  cproxy --> connectors
  connectors --> linear[(Linear)]
  connectors --> github[(GitHub)]
  execution -- clone via GitHub App --> github
  mproxy --> anthropic[(Anthropic API)]
  cproxy -- writes recorded first --> integrity
  session --> db
  integrity --> db
  cli --> collab
  cli --> session
  cli --> integrity
  db -. Litestream .-> s3[(S3-compatible storage<br/>MinIO locally)]
  integrity -. job output + manifest .-> s3
```

The container reaches nothing but the two proxies through mounted Unix sockets; API keys exist only in the service. Bounded contexts and their relationships: [boundedcontext/](.pair/adoption/tech/boundedcontext/README.md).

## Repository layout

Modular monolith, one package per bounded context ([ADR-001](.pair/adoption/tech/adr/adr-001-architecture-pattern.md)):

| Path | What it contains |
| ---- | ---------------- |
| `apps/service` | Slack frontend and composition root |
| `apps/admin-cli` | Operator CLI (`agent init`, `status`, `budget`, `doctor`, `allowlist`, `admin`, `restore`) |
| `packages/*` | One package per bounded context (target: `collaboration`, `session`, `execution`, `integrity`, `slack`, `connectors`, `shared`) |
| `tools/*` | Shared configs: `@learnn/ts-config`, `@learnn/eslint-config`, `@learnn/prettier-config` |

> The current `packages/` scaffold predates the bounded-context mapping and will be reshaped into the target list.

## Model budgets

The service checks coordinator requests and Docker pi requests that pass through its model proxy. A Slack event is one coordinator run, and its thread is the job. Managed Agents runs its own model loop outside this proxy. The service refuses to start Managed Agents whenever a run, job or day limit is configured. Without limits, remote spend remains unmetered.

Run the admin CLI with the service's environment and `DB_PATH`. Set a tariff for each model before using it. Missing prices block generation. Use whole micro-dollars per input and output token and whole micro-dollars for limits. One dollar is 1,000,000 micro-dollars.

For capped requests with a positive input price, set `ANTHROPIC_MODEL` to a fixed model ID. [Token counts are estimates](https://platform.claude.com/docs/en/build-with-claude/token-counting). Each limit must cover the model's full [input window](https://platform.claude.com/docs/en/models/overview) at the input rate plus the requested maximum output at the output rate, even for short prompts. Missing or inconsistent model metadata blocks generation. Only actual usage is charged.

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

Omitted limits have no cap. A refusal leaves the balance available for a smaller request. At midnight in Europe/Rome the day total starts over and budget blocks expire. Run and job totals persist. Each proxy lease waits for the previous generation's usage before checking the next request. The coordinator does the same for mentions in one Slack thread. Separate jobs can still spend against the same daily balance.

## Development

Requirements: Node.js >= 22.19 (v24 LTS recommended), pnpm 12.15, Docker (or OrbStack).

```bash
pnpm install
pnpm build
pnpm test
pnpm quality-gate   # ts:check + test + lint + format:check
```

Everything runs on macOS in a `dev` profile with reusable fakes for Slack, Linear, GitHub, Anthropic, Docker and pi — no external account needed. Real integrations are wired at the end of the POC ([development strategy](.pair/adoption/decision-log/2026-10-27-development-strategy.md)).

Tests use Vitest with in-memory SQLite and hand-written fakes from each package's `src/test-utils/` — no `vi.mock`.

## Channel access

Before the first start, set `LEARNN_TAG_ADMINS` for the channel in `LEARNN_TAG_CHANNEL_ID`. Optionally set `LEARNN_TAG_ALLOWLIST` for people who only need to use the bot. Both accept comma-separated Slack member IDs.

```dotenv
LEARNN_TAG_CHANNEL_ID=C0123456789
LEARNN_TAG_ADMINS=U0123456789
LEARNN_TAG_ALLOWLIST=U1234567890,W1234567890
```

An empty channel denies everyone. The first nonempty seed initializes that channel once. Include an admin in that seed so someone can manage access. SQLite keeps later changes across restarts, including removals. Admins can use the bot even without a separate allowlist entry.

To change access, set `DB_PATH` to the running service's SQLite file. Supply `SLACK_BOT_TOKEN` and your own `SLACK_USER_TOKEN` in the operator shell. Keep the user token out of the service environment. The CLI verifies your Slack identity and requires admin access in the target channel.

```bash
agent allowlist add C0123456789 U2345678901
agent admin add C0123456789 U2345678901
agent admin remove C0123456789 U2345678901
agent allowlist remove C0123456789 U2345678901
```

Changes apply to the next message. Removing admin rights keeps an explicit allowlist entry. Removing the allowlist entry leaves any admin rights intact. Keep at least one admin so you can continue managing access.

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

Start a session with `/pair-next`. Backlog: [GitHub Project](https://github.com/orgs/learnn-com/projects/3) (Kanban, WIP 2).
