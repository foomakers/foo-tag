# Decision: Connector writes enabled by the admin, without confirmation

## Date

2026-12-24

## Status

Active

## Category

Convention Adoption

## Context

[#153](https://github.com/foomakers/foo-tag/issues/153) lets the assistant write through Connectors. The PRD v2 draft asked the user to confirm each write with buttons in the thread.

## Decision

- Admin enablement replaces the confirmation buttons. A write tool is off until the admin names it in `enabledWrites` of the Connector definition. An enabled write runs for every allowed member of every channel that enables the Connector.
- Catalog write lists hold create and update tools only. Stripe has none: its single write tool also deletes.
- Every write is a row in `operations` before the call. A definite refusal is `failed`; a timeout, a 5xx or a lost answer is `uncertain`.
- The same call is identified by a hash of channel, thread, Connector, tool and input. While it is `uncertain` it is never sent again, unless the tool is declared `idempotent`.
- An operator resolves an `uncertain` write with `agent op <id> link <ref>`, checked through the tool's lookup, or `agent op <id> retry` for idempotent tools.

## Alternatives Considered

- **Confirmation buttons per write.** Slower for every request, and the person confirming sees the same text the model wrote.
- **Enabling per channel.** More precise. Two Connector definitions with different ids already give it.
- **Retrying every uncertain write.** Duplicates issues and comments: most vendors document no idempotency.

## Consequences

Hostile content read by the assistant can trigger an enabled write. Off by default, a short list per tool, the record before the call and the audit limit the damage. A model that rephrases the input on a repeated request makes a different call: the guard covers identical input only. GitHub writes and comments have no lookup tool, so an `uncertain` one stays listed.

## Adoption Impact

[PRD](../product/PRD.md), [Connectors](../tech/boundedcontext/connectors.md) and [Integrity](../tech/boundedcontext/integrity.md) contexts, [ADR-016](../tech/adr/adr-016-connector-gateway.md).
