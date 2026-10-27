# Product Requirements Document (PRD)

## 1. Overview

**Product Name:** LearnnTag  
**Version:** 0.1 (POC, increment 1)  
**Date:** 2026-10-27  
**Owner:** Gianluca Carucci (Learnn)

### Executive Summary

LearnnTag turns Slack into the collaborative frontend of a sandboxed coding agent (pi) working on a company repository. Each Slack channel is bound to one GitHub repository: mentioning the bot opens a job that, when needed, starts a sandbox with a clone of that repository and its own skills, and the team works with the agent in the thread — doing from Slack what they would do locally, together.

## 2. Product Vision & Mission

### Vision

Every team at Learnn can ask, in Slack, for any work on a repository or on company tools — refinement, analysis, recaps, and in the future code changes and pull requests — and have it executed safely by an agent that follows the repository's and the company's own skills.

### Mission

Give the team a trustworthy, collaborative agent: it runs only in an isolated sandbox, uses only the connectors a skill declares, never sees a secret, records every write on an external tool, and never loses work silently.

## 3. Problem Statement

### Current State

Refinement of stories and epics for Learnn repositories happens locally and individually: one person runs an agent with the repository's skills (e.g. pair) on their machine, and the result is shared afterwards. The backlog lives in Linear, the code on GitHub. There is no shared place where several people can drive the same agent session on a repository, and no safe way to give such an agent company credentials.

### Pain Points

- **Refinement is not collaborative:** the agent session lives on one laptop; colleagues cannot join, steer or review it while it happens.
- **Local setup is a barrier:** to use the repository's skills a person needs the repository, the tooling and the credentials on their machine.
- **Unsafe agent execution:** running an agent with company keys risks key exposure, hostile instructions inside tool content, and duplicate writes.
- **No audit trail:** it is hard to know which writes an agent made on Linear or GitHub, and to recover after a crash.

## 4. Goals & Success Metrics

### Primary Goals

1. Deliver the POC in 6 calendar weeks (30 working days) with one backend developer using a coding agent: 5 weeks of development, 1 week of pilot.
2. Make a Slack channel the collaborative frontend of a sandbox bound to its repository, with the repository's skills available in the sandbox.
3. Prove isolation, integrity and recovery: no secrets or network in the sandbox, every external write recorded, restore on an empty host.

### Success Metrics (KPIs)

All targets are measured by the end of the pilot week (end of week 6, gate D) unless stated otherwise.

- **Acceptance tests:** T01–T21 (revised for clone per job) passed - Target: 100%.
- **Pilot volume:** real jobs completed on at least 1 repository channel - Target: >= 15 jobs using >= 3 different repository skills.
- **Collaborative refinement:** refinements with more than one person in the thread, closed with the issue updated in the repository's issue tracker (Linear or GitHub) - Target: >= 5.
- **Triage efficiency:** bot mentions answered without creating a sandbox - Target: >= 30%.
- **Security and integrity:** exposed keys, isolation violations, unexplained input loss, `uncertain` operations not visible in `agent status` or the admin channel - Target: 0.
- **Latency (p95):** first visible feedback (reaction) <= 3 s; first progress update <= 15 s; job start with clone and sandbox ready <= 60 s.
- **Recovery:** restore on an empty host executed and measured - Target: done before the pilot.

## 5. Target Users

### Primary Users

**User Persona 1:** Product and engineering team member (allowlisted)

- Demographics: product manager, product engineer or tech lead at Learnn, member of a repository's channel.
- Needs: refine stories and epics with colleagues and the repository's skills without a local setup; see the result in the thread and on Linear/GitHub.
- Behaviors: mentions the bot in the repository channel, discusses in the thread, invokes a repository skill explicitly when they know which one.

**User Persona 2:** Admin / operator

- Demographics: technical owner of the service.
- Needs: bind channels to repositories, manage connectors, budget and allowlists, unblock uncertain operations and restore from a CLI; inspect health with `agent status` (active alerting is v2).
- Behaviors: uses the admin CLI (`agent init`, `status`, `doctor`, `unblock`, `restore`) and the admin Slack channel.

### User Journey

A team member mentions the bot (`@<bot-name>`, configurable) in a repository's channel. The coordinator triages: a simple request (question, status) is answered directly with no sandbox; work on the repository opens a job and a thread, clones the repository at a fixed commit into a new sandbox with the repository's skills, and starts pi. Authorized people talk to the agent in the thread (free requests or `run <skill>: …`), `//` messages stay between people. The agent asks questions with buttons when needed, updates issues in the repository's issue tracker only through granted connectors (the tracker is the one the repository declares; if it is not declared the agent asks in the thread), and posts the result in the thread.

## 6. Solution Overview

### Core Solution

One service on one host (a local machine for the POC, a cloud VPC as target) whose modules — Slack, session (triage, jobs, questions, budget), execution, integrity and connectors — share one SQLite database. Each job that needs it gets a Docker container sandbox with a clone of the bound repository, running `pi --mode rpc` with the repository's skills, reaching only a credential proxy and a model proxy.

### Key Features

#### Must-Have (P0)

1. **Channel per repository:** the admin binds each Slack channel to one GitHub repository; N channels, one bot, one service.
2. **Mention and triage:** in the main channel the bot acts only when mentioned; the coordinator answers simple requests without a sandbox and opens a job only for repository work.
3. **Sandbox per job on the repository:** clone of the bound repository at a fixed commit; the agent can read and modify files in its workspace as it would locally.
4. **Repository skills:** skills are loaded only from the cloned repository (e.g. `.claude/skills`, `.agents/skills`) and validated; a skill's declared connectors and levels bound what it can do.
5. **Thread as the frontend:** authorized users converse in the thread, invoke skills (`run <skill>: …`), answer questions with buttons; commands `status`, `stop`, `resume`, `redo`, `close`, `reopen`, `skills`.
6. **Linear and GitHub connectors:** Linear (issues, comments, labels) and GitHub (issues, comments) through the credential proxy; no push, no PR in the POC. GitHub code access is read-only (clone), sufficient for the first iteration focused on refinement.
7. **Issue tracker per repository:** where a repository's issues live (Linear or GitHub) is read from the repository itself (e.g. its pair adoption `way-of-working.md`); when the repository does not declare it, the agent asks in the thread and the answer is recorded for that channel. Only the resolved tracker's connector is granted for issue writes.
8. **Security model:** fail-closed sandbox, no external network, no secrets in the sandbox, per-skill and per-user grants.
9. **Operations and recovery:** every external write recorded before the call; after a crash, jobs that already wrote are blocked until an admin unblocks them.
10. **Configurable bot identity:** the bot name and mention handle are configuration; nothing hard-codes a name.
11. **Budget, backup, observability:** limits per run, job and day; continuous database replication and tested restore; structured logs and `agent status` (passive observability; active alerting and external heartbeat are v2).

#### Should-Have (P1)

1. **Notion connector** (first if time remains by week 5).
2. **PostHog connector** (read-only, one project).
3. **Stripe connector** (restricted read-only key).

#### Could-Have (P2)

1. **`redo` command** (sacrificed before triage).
2. **Model-based triage refinements** beyond the sandbox yes/no decision (explicit `run` always stays).

Sacrifice order if time runs out: Stripe, PostHog, Notion, `redo`, advanced triage. Sandbox, credential proxy, `operations` table, channel→repository binding and the Linear and GitHub connectors are never removed.

## 7. User Stories & Acceptance Criteria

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
- **AC2:** The sandbox has no external network; only the credential proxy and the model proxy are reachable.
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

## 8. Technical Considerations

### Architecture Overview

One service, one SQLite database (WAL) on a local persistent volume. The service is a modular monolith (one package per bounded context). Each job with a sandbox runs one `pi --mode rpc` executor (`@earendil-works/pi-coding-agent`) inside a Docker container with no network, with a per-job workspace containing the repository clone; skills are loaded only from that clone. Credentials stay in the service; the sandbox reaches a credential proxy and a model proxy over local sockets. Job output and workspace are saved to external storage with a verified manifest.

### Key Technical Requirements

- **Performance:** up to 4 concurrent sandboxes; p95 targets in section 4; clone, sandbox preparation, human wait, queue and provider unavailability measured separately.
- **Security:** fail-closed sandbox; no secrets, Docker socket or external network in the sandbox; least-privilege keys (Linear technical user, GitHub App on the bound repositories only, read-only access to code in the POC); privileged commands authorized by Slack user ID; pi version pinned.
- **Scalability:** N channels/repositories with one bot on one host; remote runners are v2.
- **Integration:** Slack (Socket Mode), Linear, GitHub (GitHub App, clone and issues API), then Notion, PostHog, Stripe; one model provider with an API key; S3-compatible storage for backups.

### Constraints

- Fixed 6-week timebox with one developer; scope adapts, duration does not. Gates A and B at the end of week 1 can stop the project.
- No commit, push or pull request from the sandbox in the POC (v2, via a git broker).
- Content from repositories and tools is untrusted; channels must be private and limited to people allowed to see the data.
- At-most-once for external writes through the `operations` table; no exactly-once promise.

## 9. Design Requirements

### UI/UX Principles

- Slack is the only user interface; the thread is the session with the sandbox.
- Commands are deterministic and handled by code; the model is used for triage, skill choice and the work itself.
- One coalesced progress message per run; the final result is published once; status is honest (never "done" before a verified save).

### Visual Requirements

- No web UI in the POC: Slack messages, buttons and attached files only; admin work from the CLI.
- No information carried by emoji alone.

## 10. Timeline & Milestones

### Development Phases

**Phase 1: Foundation** (week 1) — gates A and B are **short throw-away spikes against the real services**, only to verify the assumptions; product code is not built on them.

- Gate A, compatibility: pi pinned; skills loaded only from the clone; RPC, abort and queue; provider base URL and token counting; Slack scopes, `conversations.replies` paging, ack after persistence; Linear `issueCreate` client-ID contract; GitHub App clone.
- Gate B, isolation and recovery: sandbox with a clone and no network, credential proxy for Linear, save, crash at boundaries, restore on an empty host, 4-sandbox benchmark.

**Phase 2: Core Features** (weeks 2-5) — all development on macOS against reusable fakes (Slack, Linear, GitHub, Anthropic, Docker runtime, pi); the real integrations are wired at the end of week 5, before gate C.

- Channel binding, triage, jobs and threads, operations, questions, budget, Linear and GitHub connectors, commands, backup; Notion, PostHog, Stripe if time remains.
- Gate C (end of week 5): full flow with T01-T21 passed; 3 days of week 5 reserved for fixes and failure tests.

**Phase 3: Pilot** (week 6)

- Gate D: one week on at least one repository channel with authorized users; daily check of queues and uncertain operations; close the POC and decide on v2.

### Dependencies

- Slack workspace, Slack app named as configured (default `LearnnTag`), private repository channels, admin and allowlists (Slack IDs).
- Pilot repository with its skills (e.g. pair) and its declared issue tracker (Linear team or GitHub issues).
- GitHub App installed on the pilot repositories; Linear technical user.
- Model provider, model per executor and coordinator, pricing.
- External backup storage and key management; retention and incident owner.

## 11. Risks & Mitigations

| Risk                                          | Impact | Probability | Mitigation Strategy                                                                  |
| --------------------------------------------- | ------ | ----------- | ------------------------------------------------------------------------------------ |
| Sandbox isolation not provable                | High   | Medium      | Gate B in week 1; fail-closed; container profile verified by isolation tests (ADR-003)                        |
| Hostile instructions in repository or tool content | High | Medium   | Structural defenses: scoped connectors, no network, recorded writes, untrusted input |
| Repository skills ask for capabilities not allowed | Medium | Medium | Skills validated at clone; grants limited to declared and allowed connectors         |
| Clone time breaks the 60 s start target       | Medium | Medium      | Measure at gate B; shallow/partial clone; local mirror per repository                |
| Sensitive data visible in channels            | High   | Medium      | Private channels per repository; aggregated data rule in Stripe/PostHog skills       |
| 6-week timebox not met                        | High   | Medium      | Fixed sacrifice order; weekly gates; 3-day reserve in week 5                         |
| Late integration surprises (fakes drift from real services) | Medium | Medium | Week-1 spikes verify real behaviour; fakes are self-tested; contract tests run against real services when integrating |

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

- Increment 2 (v2): code changes with commit, push and pull requests through a git broker, CI, controlled egress for package installs, more company connectors, per-user OAuth, confirmation buttons for sensitive writes, remote runners, active monitoring (admin-channel alerts, external heartbeat, metrics and dashboards).
- The pilot outcome decides the v2 scope.

---

## Appendix

### Research & Data

Source specification: "Specifiche agente Slack su pi con subagenti per thread" (spec v2.0, 2026-10-26), amended by this PRD: sandbox per job on the channel's repository, skills from the repository, channel per repository, mention plus triage.

### Mockups & Prototypes

None in the POC.

### Additional Resources

Pi RPC commands; Slack `conversations.replies`, `users.info`; Linear API; GitHub App; Docker.
