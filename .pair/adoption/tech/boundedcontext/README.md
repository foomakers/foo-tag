# Bounded Context Catalog (Grouped)

This catalog groups LearnnTag's subdomains into five bounded contexts. Each context is **one workspace package** (ADR-001: package = bounded context). Apps (`apps/service`, `apps/admin-cli`) are frontends over these packages; `packages/shared` is the shared kernel (configuration, logging, SQLite connection).

## Why This Grouping?

One developer and one process: fine-grained contexts would add packages without autonomy gains. Grouping by cohesion keeps boundaries meaningful (two Core contexts, one Supporting, two Infrastructure) and every relationship is a contract, so a context can move out of process in v2 without changing its neighbours.

## Bounded Contexts and Subdomain Mapping

### Session (`packages/session`)

- **Type:** Core
- **Subdomains:** Collaborative Session, Budget Control
- **Description:** Owns the conversation between people and the agent: triage (sandbox yes/no), jobs, generations, runs, inputs, commands, questions and budget limits. Decides state; never runs agent code.
- See details: [session.md](./session.md)

### Execution (`packages/execution`)

- **Type:** Core
- **Subdomains:** Safe Agent Execution, Repository Workspace
- **Description:** Owns everything that runs or mediates untrusted work: per-job workspace with the repository clone and its skills, the Docker container, the pi executor, the credential proxy and the model proxy.
- See details: [execution.md](./execution.md)

### Integrity (`packages/integrity`)

- **Type:** Supporting
- **Subdomains:** External Operations Integrity
- **Description:** Owns the record of every external effect and the ability to recover: operations table, uncertain-state reconciliation, result save with manifest, replication and restore.
- See details: [integrity.md](./integrity.md)

### Slack (`packages/slack`)

- **Type:** Infrastructure
- **Subdomains:** Slack Messaging
- **Description:** Owns the Slack connection and tokens: events persisted before ack, allowlist per channel, rate limits, publishing, configurable bot identity.
- See details: [slack.md](./slack.md)

### Connectors (`packages/connectors`)

- **Type:** Infrastructure
- **Subdomains:** Tool Connectivity
- **Description:** Owns the connector model and clients for Linear and GitHub (then Notion, PostHog, Stripe): configuration, explicit operation lists, reconciliation rules.
- See details: [connectors.md](./connectors.md)

Operations Admin is not a context: it is the `apps/admin-cli` frontend over the contexts above.

## Integration Overview

All relationships: `contract`, low distance, balanced; none gated. The highest-stakes relationship is `session` ↔ `execution` (both Core, High volatility), contained by a narrow start/stop/events API.
