# ADR-028 — Environment-bound subscriptions for pi

## Status

Proposed in [#170](https://github.com/foomakers/foo-tag/issues/170). Amends [ADR-005](./adr-005-pi-model-transport.md) and [ADR-021](./adr-021-sandbox-start-from-environment.md). **OpenCode Go stays disabled. Live verification is deferred to [#216](https://github.com/foomakers/foo-tag/issues/216).**

## Date

2026-12-25

## Context

An org admin needs one subscription for the team's internal coding work. Chat models, API credentials and spending controls must remain independent. Pi runs without internet access and cannot hold a workspace credential.

## Options Considered

- A provider in the chat catalogue would make the subscription available to thread overrides.
- Giving pi the subscription key would expose it to repository code and setup scripts.
- A separate environment entry can reuse the host's Messages gate, run capability, usage settlement and audit. This keeps the key on the host.

## Decision

**Owner decision, 2026-12-26:** accept the delivery scope of #170 as the disabled implementation, subject to normal quality gates and review of offline contract and security evidence. The real-provider acceptance is moved to #216, not deemed passed. A controlled non-production live trial requires a separately authorized eligible existing workspace account, current terms and verified **Use balance** off; no activation or billing change is authorized by this decision.

Use the environment entry. The shared-use list in execution contains only `opencode-go`. The [story](https://github.com/foomakers/foo-tag/issues/170) records the owner's internal-use decision and the 2026-12-23 review of the [Go plan](https://opencode.ai/docs/console/go/) and [terms](https://opencode.ai/legal/terms-of-service). The recorded scope is a Go or Go Plus workspace service account for the organization's own work. Go Teams service accounts, personal Claude Free, Pro and Max, Codex through ChatGPT and all unlisted subscriptions are excluded. A key check cannot prove plan eligibility. The operator must confirm the terms, plan and **Use balance** off separately. None was checked live for this delivery.

- **Availability.** Production supplies no Go transport. A saved row, an API key or a crafted request cannot enable Go. Only offline tests supply a transport.
- **Administration.** Follow [ADR-018](./adr-018-console-managed-secrets.md). An org admin submits the provider, model IDs, on/off state and, on first save or replacement, a key. Reject unsupported subscriptions and Claude subscription tokens before dispatch. Check the new key once, write a new secret version, then atomically save its reference, four-character hint, settings and any zero tariffs. Failed settings writes leave the previous version selected. A disconnected secret version may remain. The console never reads back the key.
- **Binding.** Only pi can use an active subscription and a listed model. No chat answers, thread model overrides, Claude Code or Managed Agents. A new lease checks the current environment, provider, model and subscription before reading its versioned reference. Switching off invalidates the environment for the next run. The current lease can finish.
- **Transport.** Pi receives a loopback URL and a short-lived capability. The host pins one Messages route, generates a session ID per lease and injects the credential. Provider refusal, throttling or revocation fails the request without switching routes. Audit records contain metadata only. See the [offline wire contract](../../../../docs/docker-pi-contract.md#opencode-go-for-pi-170).
- **Accounting.** On activation the stores set zero prices only for the subscription's model IDs. Keep old prices for unsettled runs. Meter actual tokens once per settlement at zero spend. No run, job, day or provider spending limit blocks a priced subscription. Missing tariffs still block generation. The same model on a paid route retains its price.

## Consequences

The usage endpoint, authorization headers, response shape, provider limits and billing behavior remain unverified. The service cannot enforce the provider's balance switch. No live test has passed. Rollback requires explicitly rebinding affected environments to allowed API models.

## Adoption Impact

[Architecture](../architecture.md#sandbox-providers), [Execution](../boundedcontext/execution.md), [technology stack](../tech-stack.md), [secret custody](../infrastructure.md#secrets) and the [runbook](../../../../docs/runbook-deploy.md#opencode-go-subscriptions) describe the disabled path.
