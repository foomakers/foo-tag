# Bounded Context Catalog (Grouped)

This catalog groups LearnnTag's subdomains into six bounded contexts. Each context is **one workspace package** (ADR-001: package = bounded context). Apps (`apps/service`, `apps/admin-cli`) are frontends over these packages; `packages/shared` is the shared kernel (configuration, logging, SQLite connection).

## Why This Grouping?

One developer and one process: fine-grained contexts would add packages without autonomy gains. Grouping by cohesion keeps boundaries meaningful (three Core contexts, one Supporting, two Infrastructure) and every relationship is a contract, so a context can move out of process in v2 without changing its neighbours.

## Bounded Contexts and Subdomain Mapping

### Collaboration (`packages/collaboration`)

- **Type:** Core
- **Subdomains:** Channel Collaboration
- **Description:** Owns the collaborative conversation on Slack: channel↔repository binding, per-channel allowlist, multi-user thread inputs, commands, questions with buttons, progress and result presentation.
- See details: [collaboration.md](./collaboration.md)

### Telegram (`packages/telegram`)

- **Type:** Infrastructure
- **Subdomains:** Telegram Messaging
- **Description:** Second chat adapter on the channel ports: long polling of the Bot API, mapping of updates, HTML rendering, inline-keyboard questions, files.
- See details: [telegram.md](./telegram.md)

### Session (`packages/session`)

- **Type:** Core
- **Subdomains:** Agent Session, Budget Control
- **Description:** Owns the agent's work: triage (answer or sandbox), jobs, generations, runs, resume, budget limits.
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
- **Description:** Transport only: Slack connection and tokens, events persisted before ack, rate limits, Block Kit, files, bot identity.
- See details: [slack.md](./slack.md)

### Connectors (`packages/connectors`)

- **Type:** Infrastructure
- **Subdomains:** Tool Connectivity
- **Description:** Owns the connector model and clients for Linear and GitHub (then Notion, PostHog, Stripe): configuration, explicit operation lists, reconciliation rules.
- See details: [connectors.md](./connectors.md)

Operations Admin is not a context: it is the `apps/admin-cli` frontend over the contexts above.

## Integration Overview

All relationships: `contract`, low distance, balanced; none gated. The highest-stakes relationships are `collaboration` ↔ `session` and `session` ↔ `execution` (Core, High volatility), each contained by a narrow API.
