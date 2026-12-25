# ADR-020 — GitHub App credentials from the console

## Status

Accepted (owner decisions of 2026-12-23 in story [#177](https://github.com/foomakers/foo-tag/issues/177); human approval at PR review, risk:red). Amends [ADR-014](./adr-014-github-app-installation-tokens.md) (the App can also come from the console) and [ADR-018](./adr-018-console-managed-secrets.md) (the console reads and deletes this one key).

## Date

2026-12-24

## Context

The App ID and private key lived only in the environment, read once per container. Rotating them or finding out why a repository is refused needed the operator, a restart and logs. An org admin must do both from the console, without a stale token or a silent fallback widening access.

## Options Considered

1. **One parameter with a version per save**, as the other keys: no delete permission, but every replaced private key stays readable for up to 100 versions.
2. **A fresh parameter per save, deleted once replaced** (chosen).
3. **Checks run by the worker through the queue**: the console never reads the key, but the result needs a second store and a wait on the page.
4. **Checks run by the console API** (chosen): the answer is live, at the price of read access to one key path.

## Decision

- **Precedence**: the App saved in the console, else the App of the environment, else the legacy tokens. Fallback only when an App is absent or removed. An App that is saved but unreadable refuses every grant.
- **Pair**: App ID and key are saved together, after `GET /app` answers for that ID. Repository access is not required to save.
- **Storage**: `/foo-tag/serverless/keys/github-app/<random id>`; the store keeps App ID and reference in one item. Its reference is its own kind: no provider or Connector can name it. The page shows no part of the key.
- **Order**: put the key, publish the reference, delete the key it replaced. A failed publish deletes the new key only if the store answers that it is not the one in use.
- **Workers and runner** read the item on each use and the key through the 60-second cache. Installation tokens are cached per reference, so a rotation with the same App ID never reuses them. Work already running keeps the tokens it has.
- **Removal** clears the reference and deletes the key. It changes neither the environment nor the installation on GitHub.
- **Checks** run on every view, for each repository a channel is bound to or may use: both grants it needs, read and issue write, are requested. Verified, blocked with its cause, or unknown; never inferred. The access checks of **Canali** and Tune use the same App in force.
- **Roles**: console `ssm:GetParameter` and `ssm:DeleteParameter` on `keys/github-app/*` only, beside its write access; runner `ssm:GetParameter` on the same path.

## Consequences

- The console role can read the private key and, as before, the environment's. Any other console key stays write-only for it.
- A worker that read the reference just before a rotation reads the store again. If it still finds no key, that request is refused.
- A deleted key can serve for at most 60 seconds more. To revoke one at once, delete it on GitHub.
- Each repository request adds one consistent DynamoDB read. Each view of the page mints two tokens per repository.
- A lost answer from the store can leave an unused key in SSM: encrypted, named by nothing, safe to delete.
- The host outside the stack, `agent doctor` and `agent op` keep using the environment.
- A runner created before this version needs `KEYS_PATH` in its environment file; without it, it refuses work once an App is saved.

## Adoption Impact

[architecture.md](../architecture.md), [infrastructure.md](../infrastructure.md#secrets), [ux-ui.md](../ux-ui.md), [boundedcontext/connectors.md](../boundedcontext/connectors.md), [runbook-onboarding](../../../../docs/runbook-onboarding.md#2-github-app-least-privilege), [runbook-deploy](../../../../docs/runbook-deploy.md).
