# ADR-022 — Connectors in sandboxes

## Status

Accepted in story [#164](https://github.com/foomakers/foo-tag/issues/164). Applies [ADR-013](./adr-013-managed-agents-runs-across-invocations.md) (custom tools) to every host and [ADR-016](./adr-016-connector-gateway.md) (gateway) to sandboxes. Amends [ADR-012](./adr-012-ec2-runner-docker-pi.md) and [ADR-018](./adr-018-console-managed-secrets.md) (the runner reads Connector keys). Revisits [the grant review of #42](../../decision-log/2026-12-14-hostile-content-grant-review.md) and [the credential proxy for Managed Agents](../../decision-log/2026-11-06-credential-proxy-managed-agents.md).

Amended by [ADR-024](./adr-024-sandbox-outlives-its-run.md) for sandbox reuse across runs.

## Date

2026-12-24

## Context

The chat calls company tools through the Connector gateway. Sandboxes could not: Managed Agents had no company tools in production, and pi mounted a placeholder socket that answered nothing. The skill declaration was meant to grant them, but nothing in production built grants from it.

## Options Considered

- **Managed Agents**: MCP through a tunnel on the daemon and custom tools on Lambda, or custom tools everywhere. Chosen: everywhere. One path, no public endpoint.
- **pi**: a CLI in the image called from the shell, a third socket role, or an extension over the credential role. Chosen: the extension. pi 1.4.0 registers tools from plain JSON Schemas (`pi-extension.contract.test.ts`) and the isolation profile stays as it is.
- **Grant source**: the skill declaration, its intersection with the channel, or the channel alone. Chosen: the channel alone, as in the chat.

## Decision

- **Bridge** (`packages/execution/src/sandbox-connectors`): both agents call `ConnectorGateway` for the run's channel, thread and member. Grant, availability, key, `operations` row, repeat guard and audit are the gateway's own.
- **Grant**: the Connectors enabled for the channel, narrowed by the thread's selection, enabled writes included. Tools are listed when the sandbox starts and checked again at every call: a tool disabled later is refused before its key is read and audited `rejected-grant`. Repository content and skill declarations never change them.
- **Managed Agents**: the tools are `custom` tools of the session, never `mcp`. The process that follows the run answers them, live or from history, once per `custom_tool_use_id`. Past its deadline an invocation hands over before the next call.
- **pi**: the service opens one socket per job in the credential role (`/run/credential-proxy.sock`), serving JSON-RPC `list` and `call` to one capability bound to the job. Another job's capability, an expired one or an ended run gets 403. The launcher adds a pi extension that registers the tools.
- **Run id** in the ledger: `run-<job id>`, the same across invocations, so a call made again after a crash finds its own row.
- **Failures** (timeout, upstream error, missing key, refusal) are error results: the run goes on.
- **Uncertain writes**: the service states them in the thread when the run ends, whatever the agent says. The checkpoint carries them across invocations.
- **Keys** stay in the service. The runner role reads `keys/connector/*`. The member's id travels in the runner request; no key does.
- `PI_CREDENTIAL_PROXY_SOCKET` is gone. A value left in the settings is ignored.

## Consequences

- Hostile repository content can ask for any tool the channel has, writes included, with no confirmation. Admins enable only what they accept unattended.
- The 10 s and 16 KB limits apply to each call. There is no cap on the number of calls: the run budget and `maxRunMinutes` bound the run, not the metered tool APIs.
- A run without a known member gets no tools, and so does a request queued by an older worker.
- pi's token is readable inside its own container. It opens only that job's socket, with the same grants.
- Managed Agents refuses tool names that start with `mcp__` or `ant__`: a Connector with id `mcp` or `ant` stops its sessions from starting.
- Rollback: take the channel off its Connectors. Sandboxes then get no Connector tools.
- Real Anthropic sessions, real Connector servers and AWS are unverified.

## Adoption Impact

- [Sandbox providers](../architecture.md#sandbox-providers), [infrastructure.md](../infrastructure.md), [tech-stack.md](../tech-stack.md)
- [Execution](../boundedcontext/execution.md) and [connectors](../boundedcontext/connectors.md) contexts
