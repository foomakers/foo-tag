# Session Context

> Type: **Core**
> Package: `packages/session`

## Subdomains Covered

- Collaborative Session
- Budget Control

## Business Scope and Purpose

Owns the conversation between people and the agent: triage (sandbox yes/no), jobs, generations, runs, inputs, commands, questions and budget limits. Decides state; never runs agent code.

## Relationships Between Bounded Context and Sub Domains

- **Collaborative Session** — state machine, commands, multi-user inputs, questions
- **Budget Control** — limits per run, job and day; budget blocks

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| execution | contract | low | High | balanced | contract (start/stop run, run events) | contract tests expected; narrow API contains both Core volatilities |
| slack | contract | low | Low | balanced | contract (inbound events, publisher) | contract tests expected |
| integrity | contract | low | Medium | balanced | contract (operations queries, save/manifest) | contract tests expected |

## Integration Patterns

- Synchronous: starts and stops runs through `execution`'s public API and consumes run events.
- Inbound Slack events arrive through `slack`'s API; outbound messages go through it.
- No external system is called directly.

## Data Ownership

- conversations, inputs, jobs, runs, questions, blocks, budget ledger tables.

## Team Alignment

- Single developer with coding agents; package `packages/session`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Conversation | Slack thread: team_id + channel_id + root_ts |
| Triage | Decision to answer directly or open a job with a sandbox |
| Job | Unit of work on the channel's repository, with its workspace |
| Generation | Progressive number of a job in the same conversation |
| Run | One agent execution on a job; one active per job |
| Block | manual_stop, budget, policy, question, uncertain_operation |

## Quality Attributes

- Performance: reaction p95 <= 3 s, first progress p95 <= 15 s.
- Reliability: independent lifecycle dimensions, crash recovery, at most 4 concurrent runs.

## Encapsulated Knowledge

Lifecycle rules, triage policy, budget arithmetic.

## Change Vectors

New commands, triage policy, budget rules, multi-user input rules.
