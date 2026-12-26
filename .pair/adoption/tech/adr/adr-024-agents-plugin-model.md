# ADR-024 — Agents plugin model

## Status

Accepted in [#169](https://github.com/foomakers/foo-tag/issues/169). Amends [ADR-004](./adr-004-sandbox-provider-abstraction.md) and [ADR-005](./adr-005-pi-model-transport.md). Applies [ADR-003](./adr-003-sandbox-isolation.md) to both Docker agents.

## Date

2026-12-25

## Context

An environment can name a coding agent. An org admin needs to install Claude Code without granting a job credentials, adding a second Docker isolation policy or replacing pi.

## Options Considered

- A provider per binary would duplicate workspace, accounting and isolation code.
- One image containing every binary would couple upgrades and expose unused executables to each job.
- A fixed catalogue and one image per pinned Docker agent keep the launch protocol and provider constraints together. This is the chosen design.

## Decision

The service owns the definitions. Each specifies the version, image source, launch command, event protocol and allowed providers. Admins can select a definition. They cannot supply a recipe or a command.

Pi 1.4.0 starts active and remains the default. Its image comes from `PI_IMAGE`. Managed Agents uses the managed service without installation. Claude Code 2.1.358 uses the same Docker provider as pi and a separate stream JSON adapter.

The state in `ConfigStore` determines availability. A conditional write claims an off or failed agent. Each attempt has its own ID. A local host builds in process. On the serverless stack the console queues the attempt for the worker, which starts the EC2 runner and enqueues the build. Only a successful Docker build and version check activate the agent. Disabling Claude Code keeps the image and allows existing runs to finish. Subsequent starts and selections fail until reactivation. There is no fallback.

Queueing and building each have a 15-minute lease. This gives Docker its full nine-minute build limit even after a delayed handoff. If the final write fails, the next listing or retry after expiry marks the attempt failed. Claims predating leases count as expired. Recovery, runner handoff and completion all compare the stored attempt ID and lease so a late write cannot replace a retry.

Claude Code accepts an allowed Anthropic model with the org API key only. The service authenticates upstream calls and checks the model, budget and agent-specific betas for each generation. The isolated client receives a short-lived run capability. The repository cannot configure project hooks, MCP servers or account settings. Connector access, plugins and session resume are outside this agent's scope.

## Consequences

The owner accepts the risk of **serving other users with the org Anthropic API key** ([PRD](../../product/PRD.md), provider risks). Usage is billed to that organization. Claude subscriptions and individual logins are excluded. A new binary version needs another [contract run](../../../../docs/claude-code-contract.md) and an explicit installation. Images remain local to the Docker host.

## Adoption Impact

- [Application libraries](../tech-stack.md#application-libraries)
- [Sandbox providers](../architecture.md#sandbox-providers), [execution](../boundedcontext/execution.md) and [infrastructure](../infrastructure.md)
