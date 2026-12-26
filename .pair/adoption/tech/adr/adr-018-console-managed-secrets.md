# ADR-018 — Console-managed keys and settings

## Status

Accepted (decision taken in story #157; human approval at PR review, risk:red). Amends [ADR-010](./adr-010-dynamodb-storage-adapter.md) (the store keeps a key hint), [ADR-016](./adr-016-connector-gateway.md) and [ADR-017](./adr-017-multi-provider-model-access.md) (keys and settings change without a restart). Amended by [ADR-020](./adr-020-console-managed-github-app.md): the console also reads and deletes the GitHub App key, and only that one. Amended by [ADR-022](./adr-022-connectors-in-sandboxes.md): the runner also reads Connector keys.

## Date

2026-12-24

## Context

Provider and Connector keys lived in one SSM parameter read once per container, and models and tools in environment JSON. Every change needed the operator and a restart. An org admin must change them from the console, and a key must never come back out of it.

## Options Considered

1. **Encrypted keys in the store**: one write, but a second key-management scheme, and every store reader gets the ciphertext.
2. **Keys in the existing env parameter**: the console would have to read and rewrite every service secret.
3. **One SSM SecureString per key, behind a port** (chosen).

## Decision

- **Port** `SecretStore` (`put`, `get`) in `packages/shared/src/storage/secrets.ts`; SSM adapter in `apps/service/src/lambda/ssm-secrets.ts`, in-memory adapter for tests.
- **Location**: `/foo-tag/serverless/keys/provider/<id>` and `/foo-tag/serverless/keys/connector/<id>`.
- **Reference**: `put` returns `<name>:<parameter version>`. The settings item stores that reference and the last 4 characters. A new version is not used until its reference is saved, so a failed save keeps the previous key, and a write-only role needs no read to restore it.
- **Roles**: the console writes keys and can read or delete the GitHub App key ([ADR-020](./adr-020-console-managed-github-app.md)). The worker reads managed keys. The EC2 runner reads only GitHub App, model provider ([ADR-021](./adr-021-sandbox-start-from-environment.md)) and Connector keys ([ADR-022](./adr-022-connectors-in-sandboxes.md)). The console checks a key while it holds it: one authenticated model list for a provider, the enabling check for a Connector. A refused key is not stored.
- **Reads**: the worker resolves the key per call, cached for at most 60 seconds. Settings are read from the store on each request.
- **One write per save**: a provider's settings and cap, and a Connector's definition and availability, are each one all-or-nothing `ConfigStore` method.
- **Environment seed**: the environment still seeds settings at start, and never overwrites an item saved in the console (`access` on provider settings, `channels` on a Connector).
- **Channels of a Connector** saved in the console live in its definition and replace the `connectors` lists of the channel bindings for that Connector.
- **Default model**: when a save removes it or turns its provider off, the first model still usable becomes the default and the page says so. Choosing the default is not on this page.
- **Changes** leave one log line with actor, target and field names, never values.

## Consequences

- SSM keeps up to 100 versions of a key: revoke a replaced key at its vendor.
- Sandboxes (docker-pi, Managed Agents) and the tracker connectors still use the keys of the environment parameter.
- The console role can write the `CONFIG` partition, bindings included. Since #176 the stored bindings are the channel gate, so a write there can open a channel ([ADL](../../decision-log/2026-12-24-link-channels-from-console.md)); who may use it stays in the allowlist.
- Two admins saving the same item: the last save wins.
- To hand a setting back to the environment, delete its item and restart the worker.
- Console-managed keys exist on the serverless stack only; the host keeps environment keys.

## Adoption Impact

[architecture.md](../architecture.md), [infrastructure.md](../infrastructure.md#secrets), [boundedcontext/connectors.md](../boundedcontext/connectors.md), [boundedcontext/session.md](../boundedcontext/session.md), [runbook](../../../../docs/runbook-deploy.md).
