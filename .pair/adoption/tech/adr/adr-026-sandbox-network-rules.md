# ADR-026 — Sandbox network rules and egress proxy

## Status

Accepted in story [#167](https://github.com/foomakers/foo-tag/issues/167). Amends [ADR-003](./adr-003-sandbox-isolation.md) (a third proxy socket) and applies [ADR-019](./adr-019-environments.md) and [ADR-021](./adr-021-sandbox-start-from-environment.md). Revisits PRD 2.1 AC2.

## Date

2026-12-25

## Context

pi had no network at all, and Managed Agents used the one cloud environment configured by hand. A run that installs packages or reads a public API needs a way out, chosen by an org admin and no wider than needed.

## Options Considered

- **pi**: a Docker network with host firewall rules, or a host-side proxy on a Unix socket. Chosen: the proxy. The container keeps `--network none` and the rules are the same on macOS and Linux.
- **Managed Agents**: environments created by hand with their ids pasted in the console, or provisioned by the service. Chosen: provisioned, one current cloud id per environment.
- **`none` on pi**: no socket, or a socket that refuses everything. Chosen: the socket, so attempts are recorded and every level has one container profile.

## Decision

- **Rules**: an optional `network` on the environment: `none`, `allowlist` with 1 to 50 domains, or `open`. A domain is a hostname (that host only) or `*.domain` (its subdomains only); no IP, port or path. Org admins only. The start snapshot is the only source: repository and tool content never change them.
- **Default**: a new environment gets `none`. One without the field keeps the earlier behaviour: no network and no proxy on pi, the configured cloud environment on Managed Agents. Seeded environments have no field.
- **pi**: a job with rules gets a third read-only socket, `/run/egress-proxy.sock`. The launcher exposes it on loopback and sets the proxy variables for the setup script and pi. The proxy checks level, domain and port (80, 443), then resolves the name itself, requires every address to be public and connects to the one it checked. Private, loopback, link-local and metadata addresses are always refused.
- **Claude Code** shares the Docker provider ([ADR-024](./adr-024-agents-plugin-model.md)). It receives no egress socket or Connector grant, even if the start snapshot carries pi rules. Saving Claude Code omits the network field. A thread locked to another agent starts with explicit `none` in this environment, even if the configured legacy cloud environment allows external access. Switching back to pi or Managed Agents in the console defaults to `none`.
- **Reuse** ([ADR-025](./adr-025-sandbox-outlives-its-run.md)): rules apply at sandbox creation. A kept container or cloud session retains its initial rules. Stop it for an edit to take effect immediately. An idle pi socket drops open connections and refuses new requests until the next run activates it with a fresh run id.
- **Denials on pi**: 403, a log line and an `egressDenials` record with run, host, port and reason. Never path, headers or body. Allowed calls are not recorded.
- **Managed Agents**: `none` and `allowlist` map to `limited` networking (package managers off, MCP servers on), `open` to `unrestricted`. Each start reuses the saved cloud id only for identical rules. Different rules require a fresh id because another worker may still be opening a session with the previous id. The API must confirm the id and exact rules before a session opens. Anthropic enforces them and reports no blocked call, so the service logs the rules applied to each session (`sandbox.network.applied`).
- **Setup failures**: with explicit rules, pi and Managed Agents use Bash with `-e` and `pipefail`. A failed stage stops setup even if the final command succeeds. Scripts can handle optional failures explicitly. pi keeps POSIX mode. With no rules, pi and Claude Code retain `/bin/sh -c`.
- **Managed Agents setup**: for an explicit policy and a nonempty script, send only the setup command in a separate turn. The cloud API has no startup hook. Check [session events](https://platform.claude.com/docs/en/api/beta/sessions/events) for the exact foreground Bash call, its successful result and the end of that turn within 60 seconds. On failure request interruption, withhold the task and leave thread locks unset. A continuation starts after that turn. Without rules the first prompt still carries setup ([ADR-021](./adr-021-sandbox-start-from-environment.md)).
- **Fail-closed**: proxy, socket or cloud environment unavailable ⇒ nothing starts. The self-test also checks, inside the container, that the egress proxy refuses.
- **Not affected**: model proxy and Connectors.

## Consequences

- An allowed host can receive whatever the sandbox reads. No secret is in the sandbox; the repository is.
- pi supports HTTP and HTTPS clients through the proxy. The proxy restricts [`CONNECT` tunnels](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.6) to allowed hosts at public addresses on ports 80 and 443. It forwards bytes without inspecting the protocol inside the tunnel.
- The launcher confirms startup over IPC only after setup succeeds and pi spawns. A failed setup, a missing executable or no confirmation within 60 seconds leaves both thread locks unset on a first start.
- GitHub and package registries are not implicit in `allowlist`.
- Verified cloud setup costs an extra model turn and history reads. An agent that changes the command or asks for permission cannot confirm setup.
- Concurrent starts or a failed store write can leave extra cloud environments. The store tracks only the latest id and rules. Each start uses the id it confirmed.
- The service never deletes cloud environments. If Anthropic returns 404 for a saved id after cleanup, the service makes one creation attempt with the same rules. A failed creation or mismatched rules leave the saved id unchanged and prevent startup.
- Before a rollback, set `Rete` to `Senza regole (come prima)` on pi and Managed Agents. Resave any Claude Code environments to clear previously stored rules. Older versions cannot read the field.
- Real Anthropic environments and AWS are unverified.

## Adoption Impact

- [Sandbox providers](../architecture.md#sandbox-providers), [Execution and isolation](../infrastructure.md#execution-and-isolation), [execution context](../boundedcontext/execution.md)
- [PRD](../../product/PRD.md) 2.1 AC2 and security lines
