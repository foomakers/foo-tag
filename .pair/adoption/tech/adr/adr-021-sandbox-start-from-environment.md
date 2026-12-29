# ADR-021 — A sandbox starts from its thread's environment

## Status

Accepted in story [#163](https://github.com/foomakers/foo-tag/issues/163). Amends [ADR-004](./adr-004-sandbox-provider-abstraction.md) (who selects the sandbox provider), [ADR-005](./adr-005-pi-model-transport.md) (pi reaches three AI providers), [ADR-012](./adr-012-ec2-runner-docker-pi.md) (what the worker hands over), [ADR-018](./adr-018-console-managed-secrets.md) (who reads the keys) and applies [ADR-019](./adr-019-environments.md). Amended by [ADR-025](./adr-025-sandbox-outlives-its-run.md): the setup script runs once per sandbox, not per run.

Proposed amendment in [ADR-028](./adr-028-environment-subscriptions.md) for pi subscription bindings.

## Date

2026-12-24

## Context

`SANDBOX_PROVIDER` chose the sandbox of a whole channel and `ANTHROPIC_MODEL` its model. Environments (ADR-019) were stored but not used. pi could call Anthropic only, and on the serverless stack only skills reached the EC2 runner.

## Options Considered

- **Model and effort on Managed Agents**: one configured agent per model, or a per-session override. The pinned SDK and the API reference both accept `agent_with_overrides` with `model: { id, effort }`. Chosen: override.
- **pi on OpenAI and OpenRouter**: pi's native format for each (Responses, Chat Completions), or the Responses API for both. Chosen: Responses for both, as chat already does (ADR-017). One validator, one usage reader.
- **Lock**: a separate item, or a marker on the thread settings. Chosen: the marker. The locked values are the thread's own, so every reader sees them, and one conditional write covers both.

## Decision

- **Selection**: the effective environment (thread, channel, org) names the agent; the agent names the ADR-004 provider. Without any environment, `SANDBOX_PROVIDER` and `SANDBOX_CHANNEL_PROVIDERS` still decide.
- **Snapshot**: agent, AI provider, model, effort, setup script and variables are read once per start. Thread model and effort win over the environment's; channel and org defaults apply to chat only. An effort is sent only to a model that takes one.
- **Subscription** under [ADR-028](./adr-028-environment-subscriptions.md) (disabled). Only pi may use the environment's listed subscription model. Refuse a thread model override. Switching off blocks new starts and preserves the current lease.
- **Refusal**: missing environment, agent not installed, provider off or model not allowed ⇒ nothing starts and the valid values are listed. No fallback.
- **Lock**: written once, after the provider confirmed the start. Managed Agents fixes environment, model and effort; pi only the environment. A failed start locks nothing. There is no unlock: another thread is another sandbox. An edited environment gives later runs its new script, variables and provider, never another agent.
- **Serverless**: the worker plans. Managed Agents runs at Anthropic; every pi run, skill or conversation, goes to the EC2 runner with its snapshot. The worker has no code path that builds docker-pi.
- **Setup script**: on pi the launcher runs it before pi, with the variables; a non-zero exit ends the run. Managed Agents has no hook, so the agent runs it as its first step.
- **pi model proxy**: one route per run (provider, model, effort), checked on each generation against the settings in force. An allowlist of request fields refuses fallback lists, hosted tools, other service tiers and stored responses. The service sets the endpoint and the key.
- **Accounting**: OpenAI and OpenRouter have no trusted token count, so each request is checked at the model's full `inputLimit` plus the requested output. Reported usage is charged once. A Responses stream that ends without usage is charged its request bytes, at most `inputLimit`, plus the requested output. The ledger commits the charge and its settlement ID together. The EC2 runner journals pending charges under `/var/lib/foo-tag/model-settlements` so they survive a stop and start. Before checking a new generation, the proxy retries unconfirmed charges with their original IDs and times, so they count in the Rome day and month of use.
- **Budget on Managed Agents**: any limit blocks conversations, as before, and now skills too.

## Consequences

- A start writes the default model into the thread on Managed Agents, so chat in that thread uses it too.
- A locked model that is later disallowed cannot be replaced: continue in a new thread.
- An interrupted OpenAI or OpenRouter response can be charged more than it cost.
- The setup script runs without network on pi (ADR-003): a script that downloads packages fails there.
- The runner role reads the console-managed keys. No key enters a sandbox, the queue or a log.
- Rollback: remove the environments and their defaults ⇒ the configured provider applies again. Threads with a sandbox keep their lock.
- Real AWS and live providers are unverified: scripted upstreams, DynamoDB Local and the pinned pi were exercised.

## Adoption Impact

- [Sandbox providers](../architecture.md#sandbox-providers), [Execution and isolation](../infrastructure.md#execution-and-isolation)
- [Session](../boundedcontext/session.md), [execution](../boundedcontext/execution.md) and [collaboration](../boundedcontext/collaboration.md) contexts, [ux-ui.md](../ux-ui.md)
