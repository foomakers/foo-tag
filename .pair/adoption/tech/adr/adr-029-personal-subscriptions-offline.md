# ADR-029 — Offline personal subscription prototype

## Status

Offline scope approved on [#217](https://github.com/foomakers/foo-tag/issues/217). Provider activation requires a separate reviewed decision.

## Date

2026-12-30

## Context

Team members want to use their individual Claude Code or Codex accounts. The existing Docker profile gives repository tools the agent's operating-system identity. Provider login in that domain would put private material within reach of repository-controlled code. See the [provider feasibility assessment](../../../../docs/personal-subscriptions.md#provider-feasibility).

## Options Considered

- Run the unmodified provider CLI and repository tools together. The current profile cannot protect one from the other.
- Separate provider authentication and CLI execution from all repository-controlled tools. This remains a candidate until both pinned CLIs and their hosted terms support the required boundary.
- Model sign-in and run admission with synthetic accounts in tests and exercise the existing Docker boundary offline.

## Decision

Use a disabled, isolated implementation with synthetic verification. Collaboration resolves the current allowlisted member through the verified account link from [ADR-015](./adr-015-web-console-and-identity.md). Session scopes each synthetic sign-in to a member, provider and run. It expires, can be disconnected and can be consumed once. Execution keeps the existing Docker, mount and egress controls from [ADR-003](./adr-003-sandbox-isolation.md) and [ADR-026](./adr-026-sandbox-network-rules.md). Personal sign-in stays outside production wiring and stores no credentials. Chat carries status only.

Both providers stay disabled. Retain the agent catalogue and subscription refusals in [ADR-024](./adr-024-agents-plugin-model.md) and [ADR-028](./adr-028-environment-subscriptions.md). Launch requires a supported authentication path for the actual deployment, any applicable provider approvals, verified isolation of every repository tool in the deployed Linux profile, and separately authorized live Slack acceptance. The [provider feasibility assessment](../../../../docs/personal-subscriptions.md#provider-feasibility) records the eligibility and evidence still needed. Session reuse also requires a reviewed provider-supported persistence design.

## Disabled implementation

The owner approved offline development of the provider components on [#217](https://github.com/foomakers/foo-tag/issues/217). The production service has no personal provider driver. A request cannot enable one through a stored setting, command or environment variable.

- Collaboration verifies the current two-way membership link. Session binds a fresh sign-in to the member, channel, provider and run, consumes it once, aborts on disconnect or expiry and waits for cleanup before releasing the scope.
- Codex uses the OSS Sign in with ChatGPT loopback protocol on the member's own host. The adapter verifies the issuer, token signature, returned registration and consent. Access is single-run. Disconnect clears local credentials and calls the provider's revocation endpoint. Any registration metadata used to sign in again must stay bound to its verified member and account.
- Claude Code uses its published native sign-in, status and logout commands in a dedicated private terminal. The adapter refuses other reported auth methods for this subscription flow. The published binary retains its authentication options in the terminal. FooTag needs a supported, per-member terminal implementation with private credential storage and destruction.
- The separate repository workspace container starts from a pinned local image with network disabled. Only the workspace is mounted. It has no provider, model, connector or egress proxy socket. It must pass Docker inspection and in-container denial probes before a broker can attach. Provider authentication and inference belong to separate trusted processes.
- Provider connectivity requires an approved endpoint policy in that trusted domain and an authenticated broker that scopes **every** workspace tool request to its job. A brokered native-launch candidate now exists: the per-run workspace broker and authenticated stdio relays, native provider-specific adapters and explicit trusted domain checks are implemented. They are not registered in production; actual per-member process custody, approved egress, pinned image verification and provider eligibility remain prerequisites. The existing organization-paid routes cannot satisfy a personal subscription request.

Offline exact-binary probes demonstrated Codex remote exec-server routing and Claude tool-only MCP routing with synthetic credentials. Codex nested sandboxing failed closed under the current Docker profile; the candidate uses the existing independent workspace profile as the external sandbox, never relaxes it. See the [brokering evidence](../../../../docs/personal-subscriptions.md#brokered-execution-candidate-2026-12-31). Review of the complete production provider and tool boundary is still required before registering a driver. Current production refusals remain in force.

## Consequences

Offline evidence can establish scope checks, expiration, invalidation and the existing Docker profile's behavior. Provider account binding, billing, revocation, and the candidate trusted CLI domain still need live or pinned-provider evidence as applicable.

## Adoption Impact

[Architecture](../architecture.md#sandbox-providers) records the prototype boundary.
