# Session Context

> Type: **Core**
> Package: `packages/session`

## Subdomains Covered

- Agent Session
- Budget Control

## Business Scope and Purpose

Owns the agent's work: triage (answer directly with read-only tools, or open a job with a sandbox), jobs, generations, runs, resume after crash, budget limits, and the model and effort that answer each thread. Decides state; never runs agent code.

Also plans every sandbox start from the thread's environment, or refuses it with the valid values, and locks the thread once the sandbox exists ([ADR-021](../adr/adr-021-sandbox-start-from-environment.md)).

Decides where each later run of a thread works: in the sandbox that waits for it, or in a new one that is told the thread context ([ADR-025](../adr/adr-025-sandbox-outlives-its-run.md)).

Routes `restore <name>` after channel authorization. Checks expiry, repository access, thread choice, sandbox state and job blocks. Passes only the name and base commit through the start plan and runner. A restore always starts fresh. Keeps ordinary resume independent. Supplies the original thread and base when a different worker ends a session. See [ADR-027](../adr/adr-027-named-sandbox-patches.md).

## Relationships Between Bounded Context and Sub Domains

- **Agent Session** — triage, job and run lifecycle, resume
- **Budget Control** — limits per run, job, day and provider month; budget blocks; cap alerts

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| execution | contract | low | High | balanced | contract (start/stop run, run events) | contract tests expected; narrow API contains both Core volatilities |
| collaboration | contract | low | High | balanced | contract (inputs and commands in, results and questions out) | contract tests expected |
| integrity | contract | low | Medium | balanced | contract (operations queries, save/manifest) | contract tests expected |
| connectors | contract | low | Low | balanced | contract (tools of a channel, guarded calls) | executor injected by the service; contract tests expected |

## Integration Patterns

- Synchronous: starts and stops runs through `execution`'s public API and consumes run events.
- Inputs and commands arrive from `collaboration`; results and questions go back to it for presentation.
- Chat answers and triage call the model providers directly (Anthropic, OpenAI, OpenRouter) behind the `ModelClient` seam and the budget check ([ADR-017](../adr/adr-017-multi-provider-model-access.md)). Settings and key are read on each request; `provider-admin.ts` owns what an org admin may save ([ADR-018](../adr/adr-018-console-managed-secrets.md)).
- Coordinator answers on Anthropic models can use the channel's Connector tools, narrowed by the thread's selection, through an injected executor: at most five rounds, budget checked on each request ([ADR-016](../adr/adr-016-connector-gateway.md)).
- Apart from the model providers, no external system is called directly.

## Data Ownership

- Persisted through `SessionStore` (`packages/shared/src/storage/session.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- jobs, runs, blocks, triage decisions, budget ledger tables.
- `ThreadRun` records of skill runs that wait or run, for the console dashboard ([ADL](../../decision-log/2026-12-24-dashboard-running-work.md)).

## Team Alignment

- Single developer with coding agents; package `packages/session`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Triage | Decision to answer directly or open a job with a sandbox |
| Job | Unit of work on the thread's repository, with its workspace |
| Generation | Progressive number of a job in the same conversation |
| Run | One agent execution on a job; one active per job |
| Start plan | Sandbox provider and snapshot of the thread's environment for one start, or why it is refused |
| Resume plan | Where the thread's next run goes: same pi sandbox, same Managed Agents session, or a new sandbox |
| Thread context | Accepted requests and run results a new sandbox is told, size-capped and quoted as untrusted |
| Restore line | First line of a run's progress message that names a resumed session or the commit of a new sandbox |
| Block | manual_stop, budget, policy, question, uncertain_operation |

## Quality Attributes

- Reliability: independent lifecycle dimensions, crash recovery, at most 4 concurrent runs.

## Encapsulated Knowledge

Lifecycle rules, triage policy, budget arithmetic.

## Change Vectors

Triage policy, lifecycle rules, budget rules.
