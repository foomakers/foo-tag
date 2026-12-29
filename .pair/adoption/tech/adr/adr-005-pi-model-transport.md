# ADR-005 — Pi model transport

## Status

Accepted (amended 2026-12-25 — [ADR-024](./adr-024-agents-plugin-model.md) extends the transport to Claude Code, following [ADR-017](./adr-017-multi-provider-model-access.md) and [ADR-021](./adr-021-sandbox-start-from-environment.md))

Amended by [ADR-025](./adr-025-sandbox-outlives-its-run.md) for sandbox reuse across runs.

Proposed amendment in [ADR-028](./adr-028-environment-subscriptions.md) for an environment-bound OpenCode Go route. Disabled pending live verification.

## Date

2026-12-11 (amended 2026-12-24 and 2026-12-25)

## Context

Pi accepts an HTTP base URL for its Anthropic provider. Docker jobs run with an isolated network namespace. The service owns the Anthropic credential and needs to authorize each generation before sending a request.

## Options Considered

A pi provider extension could implement a Unix-socket transport and maintain its own streaming adapter. A loopback HTTP listener can instead carry the pinned provider's request and response over a mounted Unix socket.

## Decision

Under [ADR-024](./adr-024-agents-plugin-model.md), the same socket, capability, audit and budget checks apply to Claude Code. It can reach only Anthropic, through the service-held org API key. Each client has its own list of accepted betas.

Use a container-local loopback listener with a single Unix-socket destination. Give each container a separate socket and an expiring local capability. Bind it to the Docker job ID, run ID and generation before attaching pi. The service owns the model allowlist and upstream SDK authentication. This transport reaches the one provider of the run ([ADR-021](./adr-021-sandbox-start-from-environment.md)); without an environment, Anthropic. Coordinator answers follow [ADR-017](./adr-017-multi-provider-model-access.md).

For a pi environment bound to OpenCode Go, the [ADR-028](./adr-028-environment-subscriptions.md) fixture uses the same lease and Messages validator. Only the host adds the workspace credential and per-lease session header. Provider errors cannot change the selected route.

## Consequences

The Docker host must support binding a Unix socket into the container. Store the socket inside a private per-job host directory. The non-root container user needs write permission on the mounted socket inode. Stopping a run closes the listener and active connections.

Record each forwarding or refusal decision in SQLite before dispatch. A forward row records authorization to send the request. The executor receives the result of the upstream call separately.

## Adoption Impact

[Sandbox providers](../architecture.md#sandbox-providers) describes the model path. The opt-in Docker contract exercises the pinned pi version with a scripted Anthropic response.
