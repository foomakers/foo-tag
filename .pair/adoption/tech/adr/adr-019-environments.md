# ADR-019 — Environments: one stored item, three-level default, seed once

## Status

Accepted in story [#162](https://github.com/foomakers/foo-tag/issues/162). Amends the selection rule of [ADR-004](./adr-004-sandbox-provider-abstraction.md): from [#163](https://github.com/foomakers/foo-tag/issues/163) the effective environment, not `SANDBOX_PROVIDER`, decides how a sandbox starts.

## Date

2026-12-24

## Context

A sandbox starts from env vars: one provider, overridable per channel, and one model. Org admins need named setups (agent, AI provider, model, effort, setup script, variables) chosen per org, channel or thread, without a restart and with no secret in a sandbox.

## Options Considered

- **Keep configuration in env vars.** Nothing to store. Every change needs an operator and a restart, and a thread cannot choose.
- **Store the environment on the channel binding.** One item fewer. The config seed rewrites bindings at every start, so an admin's choice would be lost.
- **An environment as its own item, chosen by id at each level.** One more item kind and one resolution rule. Chosen.

## Decision

- An environment is one strict item: agent (`pi` or `managed-agents`), AI provider, model, optional effort, setup script (10,000 characters), variables (50). Names are unique, ignoring case. No delete; an edit applies to later sandboxes.
- "Agent" is ADR-004's sandbox provider. "Provider" is the AI provider of [ADR-017](./adr-017-multi-provider-model-access.md).
- Three levels, each holding an environment id: thread settings, channel defaults, org default. The first level with a choice wins: thread, channel, org.
- Constraints: Managed Agents runs Anthropic only, pi any provider that is on, and the model must be allowed for that provider. Providers and models are the ones in force at each request ([ADR-018](./adr-018-console-managed-secrets.md)). An environment that stops fitting is flagged invalid. It cannot be chosen, and no lower level replaces it.
- Nothing secret is stored. A save is refused, naming the variable, when a name segment is `SECRET`, `TOKEN`, `PASSWORD`, `KEY` or `CREDENTIAL`, or when a value, the script or the name matches the sandbox-exit patterns. A refusal or a log never carries the value.
- Seed once: at a start with no environment stored, one is created per agent in use by `SANDBOX_PROVIDER` and `SANDBOX_CHANNEL_PROVIDERS`, with `ANTHROPIC_MODEL`. The first becomes the org default and overridden channels get theirs. Later starts write nothing. The EC2 runner never seeds: its `SANDBOX_PROVIDER` is always `docker-pi`.
- Org admins edit environments and the org default, channel admins their channel's, allowed members their thread's in Tune. Everyone signed in reads them.
- On DynamoDB, environments, name locks and the org default live in their own `ENVIRONMENTS` partition, which the configuration seed never writes.

## Consequences

- Choices have no effect on runs until #163. The pages say so.
- After the seed, changing `SANDBOX_PROVIDER` changes runs but not the environments, until #163 removes the difference.
- The name rule refuses harmless names such as `PUBLIC_KEY`. The refusal names the variable, so it can be renamed.
- `ANTHROPIC_MODEL` missing from `FOO_TAG_PROVIDERS` seeds an environment flagged invalid until an admin picks a model.
- A version older than this one cannot read channel defaults that hold an environment, so they are cleared before a rollback.
- A DynamoDB seed is one transaction of at most 100 items: about 95 channel overrides.

## Adoption Impact

- [Sandbox providers](../architecture.md#sandbox-providers)
- [Execution and isolation](../infrastructure.md#execution-and-isolation), console role in [IaC](../infrastructure.md#infrastructure-as-code)
- [Execution](../boundedcontext/execution.md) and [collaboration](../boundedcontext/collaboration.md) contexts
- [Console pages and commands](../ux-ui.md)
