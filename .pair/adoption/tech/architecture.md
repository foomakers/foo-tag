# Architecture

## Purpose

This document contains the **validated architectural decisions** for the project. It serves as the authoritative reference for all architectural patterns, system boundaries, and design principles that have been proposed by AI and validated by the development team during the **Strategic Preparation** phase outlined in the [way-of-working.md](../../knowledge/way-of-working.md).

**Who modifies this:** Development team with AI assistance (🤖🤝👨‍💻) during Strategic Preparation  
**When:** During PRD creation, bounded context definition, and architectural decision processes  
**Authority:** All architectural implementations must follow these adopted standards

## Core Pattern

**Modular monolith** ([ADR-001](./adr/adr-001-architecture-pattern.md)): one service, one deployable, one SQLite database. Business logic lives in workspace packages shared by every frontend.

## Frontends (`apps/`)

- `service` — chat frontend (Slack, Telegram) and composition root (process lifecycle, wiring).
- `admin-cli` — operator frontend.
- `console` — web console: static site (Vite, React) that calls only the same-origin API Lambda ([ADR-015](./adr/adr-015-web-console-and-identity.md)).

New frontends reuse the same packages; no business logic lives in an app.

## Module Rules (`packages/`)

- **One package per bounded context.** Distinctions inside a context are folders, not packages, until a concrete forcing function (independent versioning/publishing, a distinct consumer) justifies a split.
- Each package exposes a public API from its entry point; importing another package's internals is forbidden.
- Dependencies point from apps to packages, never the reverse; no cycles between packages.
- Channel ports: the core (`session`, `collaboration`, `execution`) depends only on the channel-neutral ports in `packages/shared` (`channel.ts`); `packages/slack` and `packages/telegram` are the adapters and `apps/service` wires the ones the config enables (`routeChat` sends each outgoing call to the client that owns the channel) ([ADR-008](./adr/adr-008-channel-ports.md)). A boundary test enforces it.
- Storage ports: core packages depend only on the `Promise`-returning ports in `packages/shared/src/storage` (one `<Context>Store` per context, grouped in `StoragePorts`). `packages/storage-sqlite` is the only package importing `better-sqlite3`; it owns schema and migrations. `apps/service` and `apps/admin-cli` construct and inject it ([ADR-009](./adr/adr-009-storage-ports.md)). Which channels the bot acts in is read from the stored bindings through one 60-second cached reader (`bindingReader`), never from the environment ([ADL](../decision-log/2026-12-24-link-channels-from-console.md)). No unit-of-work port: each atomic operation is one port method (conditional write, idempotent claim, or all-or-nothing write of at most 100 items). A boundary test keeps the driver out of the core; `describeStorageContract` runs against every adapter. `packages/storage-dynamodb` is the second adapter and the only package importing the AWS SDK: single table, `ConsistentRead`, no GSI ([ADR-010](./adr/adr-010-dynamodb-storage-adapter.md)); `STORAGE=dynamodb` selects it in `apps/service` and in `apps/admin-cli` for `agent budget`, `agent status` and `agent op`.
- Serverless transport: `apps/service/src/lambda` holds the Lambda handlers (Function URL ingress → SQS FIFO → worker running the core on DynamoDB). It is the only place besides `packages/storage-dynamodb` importing the AWS SDK (`@aws-sdk/client-sqs`, `@aws-sdk/client-ssm`, `@aws-sdk/client-ec2`; including the runner's SQS/EC2 adapters, `lambda/runner-aws.ts`) ([ADR-011](./adr/adr-011-lambda-sqs-fifo-transport.md)). Runs longer than an invocation continue through a checkpoint (`RunCheckpointRepository`) and a self-enqueued `continue` message; skills load via the GitHub API ([ADR-013](./adr/adr-013-managed-agents-runs-across-invocations.md)).
- Web console: `apps/service/src/lambda/console.ts` is the thin HTTP handler of the third Lambda (`/api/*`); sign-in and session rules live in `packages/collaboration/src/console`, users and sessions behind `ConsoleIdentityStore`. The console never calls the worker, nor chat APIs beyond read-only calls: the dashboard's two client probes ([ADR-015](./adr/adr-015-web-console-and-identity.md), [ADL](../decision-log/2026-12-24-dashboard-running-work.md)) and the channel lookup before a link ([ADL](../decision-log/2026-12-24-link-channels-from-console.md)). Provider and Connector settings follow the same split: rules in `packages/session` (`provider-admin.ts`) and `packages/connectors` (`admin.ts`), keys behind the `SecretStore` port, read by the worker per call ([ADR-018](./adr/adr-018-console-managed-secrets.md)). GitHub App credentials too: rules in `packages/connectors` (`github/app-admin.ts`); worker and runner resolve the App in force on each use (`apps/service/src/github-source.ts`, [ADR-020](./adr/adr-020-console-managed-github-app.md)).
- docker-pi runner: `apps/service/src/runner` runs skills and conversations on one on-demand EC2 instance fed by an SQS queue; the worker only enqueues and starts it. docker-pi never runs in Lambda ([ADR-012](./adr/adr-012-ec2-runner-docker-pi.md)).
- No mandatory ports-and-adapters layer: external SDKs are wrapped only where a test needs a fake (Slack, pi, model provider, connectors) or where the PRD requires a boundary (credential proxy, model proxy).
- The package list follows the bounded-context catalog in [boundedcontext/](./boundedcontext/README.md).

## Packages (bounded contexts)

| Package | Context | Type |
| ------- | ------- | ---- |
| `packages/collaboration` | Collaboration | Core |
| `packages/session` | Session | Core |
| `packages/execution` | Execution | Core |
| `packages/integrity` | Integrity | Supporting |
| `packages/slack` | Slack | Infrastructure |
| `packages/telegram` | Telegram | Infrastructure |
| `packages/connectors` | Connectors | Infrastructure |
| `packages/shared` | Shared kernel (config, logging, channel and storage ports) | — |
| `packages/storage-sqlite` | SQLite adapter for the storage ports | Infrastructure |
| `packages/storage-dynamodb` | DynamoDB adapter for the storage ports | Infrastructure |

See [boundedcontext/](./boundedcontext/README.md). The scaffold packages created before this decision (`hub`, `runner`, `db`, `credential-proxy`, `model-proxy`, `skills-catalog`) are to be reshaped into this list.

## Sandbox Providers

Personal subscriptions for Claude Code and Codex are disabled. [ADR-029](./adr/adr-029-personal-subscriptions-offline.md) defines the disabled provider adapters, one-use member binding and separate workspace profile. Driver registration requires review of the full provider boundary.

The `execution` context exposes one sandbox-provider interface (start job, send input, events, stop, result) with two implementations ([ADR-004](./adr/adr-004-sandbox-provider-abstraction.md)):

- `managed-agents` — a Claude Managed Agents session in an Anthropic cloud environment, repository mounted, skills from the repository. First provider released.
- `docker-pi` — one isolated Docker container per sandbox running pi or Claude Code ([ADR-003](./adr/adr-003-sandbox-isolation.md)). The [agent catalogue](./adr/adr-024-agents-plugin-model.md) selects the image, launcher and event adapter. Installation state lives in `ConfigStore`.

A sandbox starts from the thread's effective environment: an agent with its AI provider, model, effort, setup script and variables, stored and seeded once ([ADR-019](./adr/adr-019-environments.md)). The agent selects the implementation; only a deployment without environments reads `SANDBOX_PROVIDER`. `session` plans the start (`sandboxPlanner`), hands the snapshot over with the job and locks on the thread what the agent fixes once the sandbox exists ([ADR-021](./adr/adr-021-sandbox-start-from-environment.md)).

A thread's sandbox outlives its run ([ADR-025](./adr/adr-025-sandbox-outlives-its-run.md)). A pi container waits for the environment's auto-stop time; a Managed Agents session continues as long as it accepts requests. `session` decides from the thread's `ThreadSandbox` record (`planResume`) and builds the context a new sandbox is told; `execution` keeps the containers and reports where a run works. No capability is valid between runs. Claude Code ends with each run and never resumes a container.

At teardown, `execution` captures local changes against the sandbox's original commit ([ADR-027](./adr/adr-027-named-sandbox-patches.md)). Docker uses isolated host Git. Managed Agents uses a verified command and session files. `integrity` supplies the operation ledger and archive. Only a verified read-back can produce a channel-scoped name in `PatchRepository`. On explicit restore, `session` authorizes a fresh start. The provider rechecks the reference, loads the bytes and applies them before work starts.

Skills have two sources ([ADR-023](./adr/adr-023-plugins-second-skill-source.md)): the thread's repository, and the plugins an org admin switched on for the channel, read from GitHub marketplaces at a pinned commit. `execution` reads a marketplace (`loadMarketplace`) and merges both sources (`resolveChannelSkills`): the repository wins a name, a name two plugins share is excluded. The set travels with the start. Managed Agents gets explicit Skills API versions, registered by the worker (`syncPluginSkills`). pi gets a read-only copy at `/plugins`, outside the clone. Claude Code has no plugin mount and refuses plugin skills. Pins and scopes live behind `MarketplaceStore`, part of `ConfigStore`.

Both Docker agents reach the model proxy through a loopback HTTP listener and a per-container Unix socket with a per-run capability. The service authenticates to Anthropic, OpenAI or OpenRouter for pi. Claude Code can use only an allowed Anthropic model with the org API key. It checks route and budget before each generation and never falls back. [ADR-005](./adr/adr-005-pi-model-transport.md), [ADR-021](./adr/adr-021-sandbox-start-from-environment.md)

The [ADR-028](./adr/adr-028-environment-subscriptions.md) OpenCode Go route is disabled. Offline tests bind a subscription to a pi environment, give the host a transport and meter reported tokens at zero spend. Neither chat nor thread overrides can select it.

Chat answers do not cross that boundary: the service calls Anthropic, OpenAI or OpenRouter with the thread's model and effort. [ADR-017](./adr/adr-017-multi-provider-model-access.md)

The execution proxy and coordinator check each model request against the [session budget](../decision-log/2026-11-02-budget-control.md) and report actual usage. Session owns the budget ledger (`SessionStore`) and block lifecycle. Execution receives the budget contract through dependency injection.

Only pi and Managed Agents can call the channel’s Connectors through the chat gateway. Managed Agents gets them as custom tools answered by the service, pi over a per-container Unix socket with a per-run capability in the credential role ([ADR-022](./adr/adr-022-connectors-in-sandboxes.md)).

Network rules belong to the environment and reach a run only through its snapshot. pi leaves through an egress proxy on a per-container Unix socket, which records each refusal; on Managed Agents the service provisions a cloud environment with the rules and Anthropic enforces them ([ADR-026](./adr/adr-026-sandbox-network-rules.md)).

Invariants for both: company tools only through our service (no keys in any sandbox), an `operations` row before every external write, job state and budget in our service. The connector gateway checks the channel grant before any key, for the coordinator and the sandboxes alike ([ADR-016](adr/adr-016-connector-gateway.md)).
