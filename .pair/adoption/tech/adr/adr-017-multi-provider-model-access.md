# ADR-017 — Multi-provider model access for chat answers

## Status

Accepted in story [#150](https://github.com/foomakers/foo-tag/issues/150), with live provider verification pending. Amends [ADR-005](./adr-005-pi-model-transport.md): the service holds keys for several providers, while the pi model proxy stays Anthropic-only until [#163](https://github.com/foomakers/foo-tag/issues/163).

## Date

2026-12-24

## Context

The coordinator answered with one Anthropic model from the environment. Teams need models from other providers and a choice per thread. Budgets, key custody and the sandbox boundary must hold for every provider.

## Options Considered

- One SDK per provider. Typed clients, with two more dependencies for a single text call each.
- OpenRouter for everything. One key and one shape, with Anthropic traffic moved behind a reseller.
- Keep the Anthropic SDK and add one `fetch` adapter over the Responses API, shared by OpenAI and OpenRouter. No new dependency, and Codex models work, since OpenAI serves them on that API only.

## Decision

- Take the third option. Every client implements `ModelClient` in `session` and passes the same budget check before a request.
- Provider keys are environment secrets. A key turns its provider on. `FOO_TAG_PROVIDERS` lists allowed models, the default model and the default effort. It holds no secret and is seeded into the configuration store at startup. Unset, it derives one entry from `ANTHROPIC_MODEL`.
- A thread stores its own model and effort. Each resolves thread first, then organization default. A model outside the list, or whose provider is off, is refused with the allowed values. No other model answers in its place.
- Triage uses the organization default model without effort. Docker pi and Managed Agents keep `config.anthropic`.
- Effort is `low`, `medium` or `high`, sent only to models that declare it. The output cap grows by a reasoning allowance, so the budget covers reasoning tokens.
- Requests to OpenAI and OpenRouter send `store: false`, refuse redirects, stop after 120 seconds and are not retried.
- Connector tools and memory proposals work with Anthropic models only. On another model the coordinator answers without them, and triage is not told about the channel's Connectors.
- Provider errors carry the status and a redacted message. Keys never reach logs, stores or replies.

## Consequences

- Non-Anthropic models need `inputLimit`: they have no token count endpoint in use, so a capped request reserves the declared window.
- Each model needs a tariff before use. OpenRouter prices vary by upstream, so its tariff must be the highest one.
- Removing a model leaves threads that chose it refused until someone picks another or sends `model default`.
- Changing models or keys in the environment requires a restart; in the console it does not ([ADR-018](./adr-018-console-managed-secrets.md)).

## Adoption Impact

- [Model access](../architecture.md#sandbox-providers)
- [AI libraries](../tech-stack.md)
- [Service secrets](../infrastructure.md#secrets)
- [Thread commands](../ux-ui.md)
- [Session](../boundedcontext/session.md) and [collaboration](../boundedcontext/collaboration.md) contexts
- [Setup and rollback](../../../../docs/runbook-deploy.md#ai-providers-and-models)
