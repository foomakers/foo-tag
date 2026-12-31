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

Use the synthetic prototype. Collaboration resolves the current allowlisted member through the verified account link from [ADR-015](./adr-015-web-console-and-identity.md). Session scopes each synthetic sign-in to a member, provider and run. It expires, can be disconnected and can be consumed once. Execution keeps the existing Docker, mount and egress controls from [ADR-003](./adr-003-sandbox-isolation.md) and [ADR-026](./adr-026-sandbox-network-rules.md). Personal sign-in stays outside production wiring and stores no credentials. Chat carries status only.

Both providers stay disabled. Retain the agent catalogue and subscription refusals in [ADR-024](./adr-024-agents-plugin-model.md) and [ADR-028](./adr-028-environment-subscriptions.md). Launch requires a supported authentication path for the actual deployment, any applicable provider approvals, verified isolation of every repository tool in the deployed Linux profile, and separately authorized live Slack acceptance. The [provider feasibility assessment](../../../../docs/personal-subscriptions.md#provider-feasibility) records the eligibility and evidence still needed. Session reuse also requires a reviewed provider-supported persistence design.

## Consequences

Offline evidence can establish scope checks, expiration, invalidation and the existing Docker profile's behavior. Provider account binding, billing, revocation, and the candidate trusted CLI domain still need live or pinned-provider evidence as applicable.

## Adoption Impact

[Architecture](../architecture.md#sandbox-providers) records the prototype boundary.
