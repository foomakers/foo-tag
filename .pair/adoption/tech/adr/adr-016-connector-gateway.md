# ADR-016 — Connector gateway: MCP servers read by the coordinator, keys service-side

## Status

Accepted (decision taken in story #152; human approval at PR review, risk:red). Amended by [ADR-022](./adr-022-connectors-in-sandboxes.md): sandboxes call Connectors through the gateway too.

## Date

2026-12-24

## Context

Members ask for company data that lives in Linear, GitHub, Notion, PostHog or Stripe. The coordinator answered without tools; company tools were reachable only from a sandbox through the credential proxy, and on Lambda sessions have no `mcp` at all ([ADR-013](./adr-013-managed-agents-runs-across-invocations.md)). Epic #146 makes a Connector an MCP server with a shared service key, admin-allowed tools and free reads. Tool content is untrusted and must not widen what the model can do.

## Options Considered

1. **Reuse the credential-proxy pipeline**: it lives in `packages/execution`, which already depends on `packages/connectors`: a cycle.
2. **Provider-side MCP (the model API connects to the servers)**: no loop to write, but the keys leave our service and calls escape our grant check and audit.
3. **`@modelcontextprotocol/sdk`**: complete, but a new dependency for three methods. Adopt it through a new ADR if a catalog server needs more.
4. **Gateway in `packages/connectors` with a minimal MCP client** (chosen).

## Decision

- **Gateway** (`packages/connectors/src/gateway`), transport-neutral so #164 can reuse it. Order per call: channel grant → availability → key → upstream → audit. A refused tool never reaches the key reader.
- **Operation list** = the Connector's explicit read list ∩ the admin's allow list. The read list comes from the catalog preset, or from the definition of a custom server. The server's own `readOnlyHint` is not trusted. A listed tool missing upstream is not offered.
- **MCP client**: JSON-RPC over Streamable HTTP with `fetch` (`initialize`, `tools/list`, `tools/call`), 10 s per operation, 5 MB cap, no redirects, errors without key or body.
- **Keys**: named by `keyRef`, read from the service environment (SSM parameter on Lambda) or, when saved in the console, through the secrets port ([ADR-018](./adr-018-console-managed-secrets.md)), sent as a bearer token. Strict schemas reject any other field. A result containing the key is dropped.
- **Coordinator**: at most 5 tool rounds, then an answer without tools; every request passes the budget check. Results are capped at 16 KB and enter only as tool results.
- **Audit**: one record per call in `ConnectorsStore` (channel, thread, user, connector, tool, outcome, time), no arguments or bodies. Reads write no `operations` rows.
- **Writes** (#153): off by default, enabled per tool by the admin, recorded in `operations` before the call and never repeated while uncertain. [Decision](../../decision-log/2026-12-24-admin-enabled-connector-writes.md).
- **Availability**: HTTP 401 marks `mcp:<id>` `revoked` until enabling succeeds again at a service start. The prefix keeps it apart from the tracker connectors `linear` and `github`.
- **Enabling**: `FOO_TAG_CONNECTORS` + `connectors` on a channel binding. At start each enabled Connector is checked with its key; a failure is logged with its reason and does not stop the service.

Amends the tech-stack rule "connector clients only inside the credential proxy": the coordinator and, since [ADR-022](./adr-022-connectors-in-sandboxes.md), sandboxes call Connectors through the gateway. Tracker connectors are unchanged.

## Consequences

- Any allowed member reads what the shared key can read: scope the key, not only the tool list.
- Each tool round is one more model request; budgets bound the cost.
- A vendor that renames a tool makes it disappear, never opens a new one.
- A server that accepts only OAuth stays in the catalog but cannot be enabled. `oauthOnly` on its entry makes enabling fail with that reason and keeps its key unread (#185). As of 2026-12-24 `linear`, `github`, `notion`, `posthog` and `stripe` are not checked with a real key and none is flagged: `catalog.contract.test.ts` runs when `MCP_CONTRACT_<PRESET>_KEY` is set (follow-up: #180).

## Adoption Impact

- [tech-stack.md](../tech-stack.md), [architecture.md](../architecture.md), [boundedcontext/connectors.md](../boundedcontext/connectors.md), [boundedcontext/session.md](../boundedcontext/session.md).
