# Product Requirements Document (PRD)

## 1. Overview

**Product Name:** FooTag  
**Version:** 0.2 (POC increment 1; increments 2–3 planned)  
**Date:** 2026-12-22  
**Owner:** Gianluca Carucci (Learnn)

### Executive Summary

FooTag turns Slack into the collaborative frontend of a sandboxed coding agent (pi) working on a company repository. Mentioning the bot opens a thread and, when code work is needed, starts a sandbox with a clone of a repository and its skills; the team works with the agent in the thread — doing from Slack what they would do locally, together. Increment 1 binds each channel to one repository. Initiative #145 (increments 2–3) makes FooTag a configurable team assistant: it chats without repository or sandbox using the configured AI providers and company tools (Connectors), is managed from a web console, and opens a code sandbox only when needed; the channel→repository binding becomes a list of allowed repositories with an optional default (#161, [decision](../decision-log/2026-12-24-channel-repositories.md)).

## 2. Product Vision & Mission

### Vision

Every team at Learnn can ask, in Slack, for any work on a repository or on company tools — refinement, analysis, recaps, and in the future code changes and pull requests — and have it executed safely by an agent that follows the repository's and the company's own skills. It is also the team's daily assistant for non-code work, at low idle cost.

### Mission

Give the team a trustworthy, collaborative agent: it runs only in an isolated sandbox, uses only the connectors allowed to it (by the skill; from increment 2 also by the admin, per channel), never sees a secret, records every write on an external tool, and never loses work silently.

## 3. Problem Statement

### Current State

Refinement of stories and epics for Learnn repositories happens locally and individually: one person runs an agent with the repository's skills (e.g. pair) on their machine, and the result is shared afterwards. The backlog lives in Linear, the code on GitHub. There is no shared place where several people can drive the same agent session on a repository, and no safe way to give such an agent company credentials.

### Pain Points

- **Refinement is not collaborative:** the agent session lives on one laptop; colleagues cannot join, steer or review it while it happens.
- **Local setup is a barrier:** to use the repository's skills a person needs the repository, the tooling and the credentials on their machine.
- **Unsafe agent execution:** running an agent with company keys risks key exposure, hostile instructions inside tool content, and duplicate writes.
- **No audit trail:** it is hard to know which writes an agent made on Linear or GitHub, and to recover after a crash.
- **Rigid setup (from increment 2, #145):** every channel is bound to one repository, only Anthropic models are used, connectors are fixed (Linear, GitHub), configuration lives in env files and the CLI, there is no web UI.

## 4. Goals & Success Metrics

### Primary Goals

1. Deliver the POC in 6 calendar weeks (30 working days) with one backend developer using a coding agent: 5 weeks of development, 1 week of pilot.
2. Make a Slack channel the collaborative frontend of a sandbox bound to its repository, with the repository's skills available in the sandbox.
3. Prove isolation, integrity and recovery: no secrets or network in the sandbox, every external write recorded, restore on an empty host.
4. After the POC and epic #129 (#145): daily use beyond code refinement at low idle cost.

### Success Metrics (KPIs)

All targets are measured by the end of the pilot week (end of week 6, gate D) unless stated otherwise.

- **Acceptance tests:** T01–T21 (revised for clone per job) passed - Target: 100%.
- **Pilot volume:** real jobs completed on at least 1 repository channel - Target: >= 15 jobs using >= 3 different repository skills.
- **Collaborative refinement:** refinements with more than one person in the thread, closed with the issue updated in the repository's issue tracker (Linear or GitHub) - Target: >= 5.
- **Triage efficiency:** bot mentions answered without creating a sandbox - Target: >= 30%.
- **Security and integrity:** exposed keys, isolation violations, unexplained input loss, `uncertain` operations not visible in `agent status` or the admin channel - Target: 0.
- **Latency (p95):** first visible feedback (reaction) <= 3 s; first progress update <= 15 s; job start with clone and sandbox ready <= 60 s.
- **Recovery:** restore on an empty host executed and measured - Target: done before the pilot.

The targets above apply to increment 1. For #145 the measures are active threads per week, connector reads and cost per provider; **targets to be defined** at refinement.

## 5. Target Users

### Primary Users

**User Persona 1:** Product and engineering team member (allowlisted)

- Demographics: product manager, product engineer or tech lead at Learnn, member of a repository's channel.
- Needs: refine stories and epics with colleagues and the repository's skills without a local setup; see the result in the thread and on Linear/GitHub.
- Behaviors: mentions the bot in the repository channel, discusses in the thread, invokes a repository skill explicitly when they know which one.

**User Persona 2:** Admin / operator

- Demographics: technical owner of the service.
- Needs: bind channels to repositories, manage connectors, budget and allowlists, unblock uncertain operations and restore from a CLI; inspect health with `agent status` (active alerting is v2).
- Behaviors: uses the admin CLI (`agent init`, `status`, `doctor`, `unblock`, `restore`) and the admin Slack channel; from increment 2 the web console.

**Roles (increment 2, #156):** org admin (providers, caps, Connectors, roles, org defaults), channel admin (channel defaults) and member (threads of allowed channels). Any allowed channel member can change a thread's settings; channel and org defaults are admin-only.

### User Journey

A team member mentions the bot (`@<bot-name>`, configurable) in a repository's channel. The coordinator triages: a simple request (question, status) is answered directly with no sandbox; work on the repository opens a job and a thread, clones the repository at a fixed commit into a new sandbox with the repository's skills, and starts pi. Authorized people talk to the agent in the thread (free requests or `run <skill>: …`), `//` messages stay between people. The agent asks questions with buttons when needed, updates issues in the repository's issue tracker only through granted connectors (the tracker is the one the repository declares; if it is not declared the agent asks in the thread), and posts the result in the thread.

## 6. Solution Overview

### Core Solution

Increment 1: one service on one host (a local machine for the POC) whose modules — Slack, session (triage, jobs, questions, budget), execution, integrity and connectors — share one SQLite database. Each job that needs it gets a sandbox through a configurable provider: first a Claude Managed Agents session in an Anthropic cloud environment (repository mounted, repository skills), then a Docker container running `pi --mode rpc` for multi-model use; in both, company tools are reached only through our credential proxy.

Target (epic #129, owner decision 2026-12-21): a serverless core independent of the chat client (Slack or Telegram): channel adapter → Lambda → queue → Lambda core → DynamoDB; skills run on Managed Agents or on on-demand EC2 with pi, never in Lambda. #145 builds on it: chat without sandbox runs in the coordinator (Messages API); a sandbox (Managed Agents or pi) starts only for code work.

### Key Features

#### Must-Have (P0) — increment 1

1. **Configured channels:** An admin can bind a Slack or Telegram channel to one GitHub repository; from increment 3, to a list of allowed repositories with an optional default (#161, [decision](../decision-log/2026-12-24-channel-repositories.md)). A configured channel without a repository supports chat only. One bot and one service support multiple channels.
2. **Mention and triage:** in the main channel the bot acts only when mentioned; the coordinator answers simple requests without a sandbox and opens a job only for repository work.
3. **Sandbox per job on the repository:** clone of the thread's repository at a fixed commit; the agent can read and modify files in its workspace as it would locally.
4. **Repository skills:** skills are loaded only from the cloned repository (e.g. `.claude/skills`, `.agents/skills`) and validated; a skill's declared connectors and levels bound what it can do.
5. **Thread as the frontend:** authorized users converse in the thread, invoke skills (`run <skill>: …`), answer questions with buttons; commands `status`, `stop`, `resume`, `redo`, `close`, `reopen`, `skills`.
6. **Linear and GitHub connectors:** Linear (issues, comments, labels) and GitHub (issues, comments) through the credential proxy; no push, no PR in the POC. GitHub code access is read-only (clone), sufficient for the first iteration focused on refinement.
7. **Issue tracker per repository:** where a repository's issues live (Linear or GitHub) is read from the repository itself (e.g. its pair adoption `way-of-working.md`); when the repository does not declare it, the agent asks in the thread before any backlog operation and the answer is recorded for that repository, never reused for another one of the channel. Only the resolved tracker's connector is granted for issue writes.
8. **Security model:** fail-closed sandbox, no external network unless an org admin opens it per environment (ADR-026), no secrets in the sandbox, per-skill and per-user grants.
9. **Operations and recovery:** every external write recorded before the call; after a crash, jobs that already wrote are blocked until an admin unblocks them.
10. **Configurable bot identity:** the bot name and mention handle are configuration; nothing hard-codes a name.
11. **Budget, backup, observability:** limits per run, job and day; continuous database replication and tested restore; structured logs and `agent status` (passive observability; active alerting and external heartbeat are v2).

#### Should-Have (P1) — increment 1

1. **Notion connector** (first if time remains by week 5).
2. **PostHog connector** (read-only, one project).
3. **Stripe connector** (restricted read-only key).

#### Could-Have (P2) — increment 1

1. **`redo` command** (sacrificed before triage).
2. **Model-based triage refinements** beyond the sandbox yes/no decision (explicit `run` always stays).

Sacrifice order if time runs out: Stripe, PostHog, Notion, `redo`, advanced triage. Sandbox, credential proxy, `operations` table, channel→repository binding and the Linear and GitHub connectors are never removed.

#### Increment 2 — Team assistant (#146, P1)

1. **UI mockups first** (#148, approved 2026-12-22): no UI story is Ready without an approved mockup; all UI uses `packages/brand` and passes its contrast and axe checks (WCAG 2.1 AA).
2. **Chat without repository:** Allowed members get coordinator replies in configured channels without a sandbox (#149). For backlog questions, the bot asks which repository to use and waits for an authorized binding. If none is available, it explains how to set one up. Once a repository is available, its tracker rules apply.
3. **Multiple AI providers:** central API keys, not only Anthropic; allowed models; model and effort selectable in the thread; monthly cap per provider with admin alert at 80% and refusal at 100%, on top of the run, job and day limits (#150, #151).
4. **Connectors (MCP servers):** shared service keys (not personal), kept service-side; default catalog Linear, GitHub, Notion, PostHog, Stripe; enabled per channel; only admin-allowed tools; reads free, writes only when enabled by an admin, without per-action confirmation, recorded in `operations` before the call and never sent twice while the outcome is unknown; admin enablement replaces the confirmation buttons of the first v2 draft (#152, #153, [decision](../decision-log/2026-12-24-admin-enabled-connector-writes.md)).
5. **Web console:** Google sign-in limited to the company domain, chat user linked by a signed link, roles; Providers, Connectors, Channels, Users and roles (#154–#158).
6. **Tune:** per-thread settings page linked from the chat; resolution thread > channel > org (#159).
7. **Dashboard:** status, running work, costs, alerts; admins see all threads, members their own (#160).
8. **Tenancy:** one org now; ready for more clients and more instances of the same client on one deployment, with org-shared settings enabled per instance or channel.

Out of scope: usage and audit dashboards, identity providers other than Google, per-user connector OAuth, per-action write confirmation.

#### Increment 3 — Code work (#147, P2)

1. **Repository in the thread:** named, or proposed from context and confirmed, among the channel's allowed repositories, with an optional channel default; one per thread, locked with the sandbox; GitHub App (#161, #126, #127, [decision](../decision-log/2026-12-24-channel-repositories.md)).
2. **Environments:** agent, provider, default model and effort, setup script, non-secret variables, network rules; default chosen by thread, channel, org; locked once the sandbox exists (on Managed Agents model and effort are locked too) (#162, #167).
3. **On-demand sandbox:** started only when needed; stopped when idle and resumed with the thread context; unsaved changes kept as a named patch in our storage (#163, #165, #166).
4. **Connectors in the sandbox** with the same rules as the chat; no connector key inside it (#164).
5. **Plugins (skill packages):** from admin-added marketplaces at a pinned commit, enabled per instance or channel, usable in the sandbox alongside repository skills (#168).
6. **Agents (coding agents):** plugin mechanism to build and install them; pi.dev installed by default; Managed Agents (Claude API only); Claude Code with an org API key (#169).
7. **Subscriptions bound to an environment:** only for providers whose terms allow shared use; credential outside the sandbox; Claude Free/Pro/Max never used (#170).

Out of scope: push and pull requests (#3), changing model mid-session on Managed Agents, public marketplaces and auto-update, agents beyond the three above, usage and audit dashboards.

## 7. User Stories & Acceptance Criteria

Epics 1–3 are increment 1; epics 4–5 summarize #146 and #147, whose stories (#148–#170) hold the detailed criteria.

### Epic 1: Slack as the collaborative frontend of a repository sandbox

**User Story 1.1:** As a team member I want to mention the bot in my repository's channel so that I get an answer or a working sandbox on that repository.

- **AC1:** Without a mention, messages in the main channel are ignored by the bot.
- **AC2:** A simple request is answered without creating a sandbox.
- **AC3:** Repository work opens a thread and a sandbox with a clone of the bound repository at a recorded commit.

**User Story 1.2:** As a team member I want to work with the agent and my colleagues in the thread so that refinement is collaborative.

- **AC1:** Messages of authorized users in the thread become input for the next run; `//` messages are not passed to the model.
- **AC2:** `run <skill>: …` runs a skill of the cloned repository without model triage.
- **AC3:** The final result is posted once, listing the tools read and the writes made, with links to the updated issues.

**User Story 1.3:** As a team member I want the agent to use the issue tracker my repository declares so that refinements land where the team works.

- **AC1:** The tracker (Linear or GitHub) is resolved from the cloned repository before any issue write.
- **AC2:** If the repository declares none, the agent asks in the thread and records the answer for that channel.
- **AC3:** Issue writes go only to the resolved tracker; the other tracker's connector is not granted for writes.

### Epic 2: Safe execution

**User Story 2.1:** As an admin I want jobs to run with only the connectors their skill declares so that keys and data stay protected.

- **AC1:** No API key or secret exists in the sandbox; connectors are local unauthenticated endpoints behind the credential proxy.
- **AC2:** The sandbox has no external network by default; only the credential proxy and the model proxy are reachable. An org admin can allow listed domains or any public destination per environment; on pi only through the egress proxy (ADR-026).
- **AC3:** A user not authorized for a required connector or channel is told before anything runs.

**User Story 2.2:** As an admin I want every external write recorded so that a crash never causes silent duplicate writes.

- **AC1:** Each write creates an `operations` row before it is forwarded, with a stable key when the tool allows it.
- **AC2:** After a crash a job that already wrote is blocked until an admin unblocks it.
- **AC3:** The system never says "done" before the result is saved and verified.

### Epic 3: Operations

**User Story 3.1:** As an admin I want to bind channels to repositories and operate the service so that it runs reliably.

- **AC1:** `agent init` validates Slack, channel→repository bindings, connectors and storage before the service starts.
- **AC2:** The database is replicated continuously and a restore on an empty host is executed and measured.
- **AC3:** Budget limits are checked before every model request; `agent status` shows queues, blocks, uncertain operations, budget and backup age.

### Epic 4: Team assistant with a console (#146)

**User Story 4.1:** As a team member I want to ask the assistant in a thread with no repository so that I get answers from company data without waiting for a sandbox.

- **AC1:** The thread gets answers from the configured provider and the Connectors enabled for its channel; no sandbox starts.
- **AC2:** A backlog question without a repository gets a repository question and setup guidance. Code and skill requests get setup guidance. A mixed request also gets an answer to the part that can be handled without a repository.

**User Story 4.2:** As an admin I want to configure providers, caps, Connectors, channels and roles from the console so that no file is needed.

- **AC1:** Changes apply without restart or deploy; stored keys are never shown again.
- **AC2:** Accounts outside the company domain are refused; users without the admin role cannot change channel or org defaults.
- **AC3:** Every connector write is admin-enabled and recorded before the call.

### Epic 5: On-demand code work (#147)

**User Story 5.1:** As a team member I want to work on a repository from a thread in a sandbox that starts only when needed so that code work happens in the same conversation.

- **AC1:** The sandbox starts on a confirmed, allowed repository with the effective environment; nothing runs in Lambda.
- **AC2:** An idle sandbox stops and resumes with the thread context; unsaved changes are recoverable by name.
- **AC3:** No key or subscription credential ever enters a sandbox.
- **AC4:** Admin-enabled Plugins and Connectors are usable inside the sandbox.

## 8. Technical Considerations

### Architecture Overview

One service, one SQLite database (WAL) on a local persistent volume. The service is a modular monolith (one package per bounded context). Each job with a sandbox runs through a sandbox provider (ADR-004): `managed-agents` (Claude Managed Agents session, first) or `docker-pi` (one `pi --mode rpc` executor, `@earendil-works/pi-coding-agent`, inside a Docker container with no network, second), with a per-job workspace containing the repository clone; skills are loaded only from that clone. Credentials stay in the service; the sandbox reaches a credential proxy and a model proxy over local sockets. Job output and workspace are saved to external storage with a verified manifest.

Target from epic #129 (ADR-009–012): storage ports over DynamoDB, serverless transport (Function URL, SQS FIFO, worker Lambda), on-demand EC2 for pi; the current host service stays in use until delivered. ADRs to record for #145: web console and identity; multi-provider model proxy (amends ADR-005); connector gateway (extends ADR-012; on Managed Agents the worker runs connectors, no public endpoint); Agents plugin model (amends ADR-004); sandbox network rules for pi through an egress proxy (amends ADR-003).

### Key Technical Requirements

- **Performance:** up to 4 concurrent sandboxes; p95 targets in section 4; clone, sandbox preparation, human wait, queue and provider unavailability measured separately.
- **Security:** fail-closed sandbox; no secrets or Docker socket in the sandbox; external network only by the rules of its environment, default none for new ones (ADR-026); least-privilege keys (Linear technical user, GitHub App on the bound repositories only, read-only access to code in the POC); privileged commands authorized by Slack user ID; pi version pinned.
- **Scalability:** N channels/repositories with one bot on one host; remote runners are v2.
- **Integration:** Slack (Socket Mode), Linear, GitHub (GitHub App, clone and issues API), then Notion, PostHog, Stripe; Anthropic, OpenAI and OpenRouter with API keys for chat answers, Anthropic only for sandbox runs; S3-compatible storage for backups. From increment 2: MCP connectors, Google sign-in, Telegram.

### Constraints

- Fixed 6-week timebox with one developer; scope adapts, duration does not. Gates A and B at the end of week 1 can stop the project.
- No commit, push or pull request from the sandbox in the POC (later, via a git broker, #3).
- #145 starts after all of epic #129 is complete, and every story is refined before the first one starts.
- Provider terms: Claude Free/Pro/Max credentials are never used; subscriptions only where the terms allow shared use.
- Increment 1 rules keep applying: no key in a sandbox, untrusted content, recorded writes.
- Content from repositories and tools is untrusted; channels must be private and limited to people allowed to see the data.
- At-most-once for external writes through the `operations` table; no exactly-once promise.

## 9. Design Requirements

### UI/UX Principles

- Increment 1: Slack is the only user interface; the thread is the session with the sandbox. From increment 2 the chat stays the working interface and the web console is for settings and monitoring.
- Commands are deterministic and handled by code; the model is used for triage, skill choice and the work itself.
- One coalesced progress message per run; the final result is published once; status is honest (never "done" before a verified save).

### Visual Requirements

- No web UI in the POC: Slack messages, buttons and attached files only; admin work from the CLI.
- From increment 2: web console and Tune page on the `packages/brand` kit, WCAG 2.1 AA.
- No information carried by emoji alone.

## 10. Timeline & Milestones

### Development Phases

Every increment is released on the real services (dogfooding on `foomakers/foo-tag` first); local development and tests run in isolation against fakes.

**Phase 1: First increment** (week 1)

- E1 "Ask foo-tag from Slack" (#4) released on real Slack, GitHub and Anthropic — gate A verified for these services.

**Phase 2: Core increments** (weeks 2-5)

- E2 "Collaborative thread on Slack" (#5); E3 "Sandboxed refinement on Managed Agents" (#52) — first sandbox provider (ADR-004); E4 "Reliable, operable service" (#7) — crash, restore, budget; E5 "Docker + pi sandbox provider" (#6) — gate B (container isolation, pi RPC), multi-model.
- Gate C (end of week 5): full flow on foo-tag with T01-T21 passed; 3 days of week 5 reserved for fixes and failure tests.

**Phase 3: Pilot** (week 6)

- E6 "Refinement on Learnn repos with Linear" (#8): Linear connector, onboarding of `learnn-com/learnn`, then `learnn-com/website`.
- Gate D: one week with authorized users; KPI measurement; close the POC and decide on v2.

**Increments 2–3** (#145, after epic #129; no dates set)

- Order: team assistant (#146), then code work (#147). The mockup story (#148) comes first and blocks every UI story.

### Dependencies

- #145: epic #129 complete (including #140 and #141); #126 (GitHub App); Google sign-in on the company domain; provider API keys.
- Slack workspace, Slack app named as configured (default `FooTag`), private repository channels, admin and allowlists (Slack IDs).
- Pilot repository with its skills (e.g. pair) and its declared issue tracker (Linear team or GitHub issues).
- GitHub App installed on the pilot repositories; Linear technical user.
- Model provider, model per executor and coordinator, pricing.
- External backup storage and key management; retention and incident owner.

## 11. Risks & Mitigations

| Risk                                          | Impact | Probability | Mitigation Strategy                                                                  |
| --------------------------------------------- | ------ | ----------- | ------------------------------------------------------------------------------------ |
| Sandbox isolation not provable                | High   | Medium      | Gate B in week 1; fail-closed; container profile verified by isolation tests (ADR-003)                        |
| Hostile instructions in repository or tool content | High | Medium   | Structural defenses: scoped connectors, no network by default and rules never read from content, recorded writes, untrusted input |
| Repository skills ask for capabilities not allowed | Medium | Medium | Skills validated at clone; grants limited to declared and allowed connectors         |
| Clone time breaks the 60 s start target       | Medium | Medium      | Measure at gate B; shallow/partial clone; local mirror per repository                |
| Sensitive data visible in channels            | High   | Medium      | Private channels per repository; aggregated data rule in Stripe/PostHog skills       |
| 6-week timebox not met                        | High   | Medium      | Fixed sacrifice order; weekly gates; 3-day reserve in week 5                         |
| Fakes drift from real services | Medium | Medium | Every increment released on real services; fakes are self-tested; contract tests against real services |
| Enabled connector writes run without confirmation (hostile content) | High | Medium | Writes off by default, enabled per tool by an admin; recorded before the call; disallowed calls refused and recorded |
| Provider terms forbid shared subscription or API key use | High | Medium | Claude Free/Pro/Max excluded; binding refused where terms forbid; Claude Code with org API key for other users: risk accepted by the owner |
| AI spend grows with multiple providers | Medium | Medium | Monthly cap per provider, 80% alert, run/job/day limits |

## 12. Launch & Go-to-Market

### Launch Strategy

Internal pilot: one week on at least one repository channel with authorized users and real refinements, then decide on v2.

### Marketing & Communication

- Internal communication in Slack to the pilot team; message: "do from the channel what you would do locally on the repository, together".

### Support & Documentation

- Admin runbook: `agent init`, channel binding, `status`, `doctor`, `unblock`, `restore`.
- User help through the `skills` command and a pinned message in each repository channel.

## 13. Post-Launch

### Monitoring & Analytics

- Pending inputs and oldest age, active and queued sandboxes, triage rate (answered without sandbox), blocks by reason, failed checkpoints, `uncertain` operations, budget used, disk space, last backup age.
- JSON logs with job, run, input and operation IDs, secrets masked; metrics read through `agent status`. Active alerting (admin channel) and an external heartbeat are v2.

### Iteration Plan

- Increment 2: team assistant (#146). Increment 3: code work (#147).
- Later: push and pull requests through a git broker (#3), CI, per-user connector OAuth, usage and audit views, external heartbeat and active monitoring.

---

## Appendix

### Open Points

- #145 success targets; dates and capacity of increments 2–3.
- Initial list of AI providers, allowed and default models.
- Which providers' terms allow shared subscription use (ChatGPT/Codex on a shared server not verified).
- How skill-declared connector grants (increment 1) combine with channel enablement and admin-allowed tools.
- Idle timeout, patch retention period.
- Mockups do not cover the setup wizard, Audit and mobile layout.

### Research & Data

Source specification: "Specifiche agente Slack su pi con subagenti per thread" (spec v2.0, 2026-10-26), amended by this PRD: sandbox per job on the channel's repository, skills from the repository, channel per repository, mention plus triage. Initiative #145 (2026-12-22) changes the channel rule to an optional default.

### Mockups & Prototypes

None for increment 1. Console and Tune mockups for #145: attached to #148 (approved 2026-12-22).

### Additional Resources

Pi RPC commands; Slack `conversations.replies`, `users.info`; Linear API; GitHub App; Docker.
