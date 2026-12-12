# Decision: Check model spend in the service

## Date

2026-11-02, updated 2026-12-12 after #26

## Status

Active

## Category

Design

## Context

#36 limits model spend per run, job and Rome calendar day. [ADR-005](../tech/adr/adr-005-pi-model-transport.md) supplies the executor proxy, and the coordinator makes its own model requests.

## Decision

Session owns the SQLite tables `budget_tariffs`, `budget_limits`, `budget_ledger` and `blocks`. The execution proxy receives a budget contract so the packages stay acyclic. The service counts prompt tokens with the provider and checks the requested maximum output before generation. The proxy uses its lease's run and job IDs. For coordinator calls the Slack event identifies the run and its thread identifies the job.

Operators set integer micro-dollar prices for each input and output token. One dollar equals 1,000,000 micro-dollars. An unset limit imposes no cap. A missing tariff prevents generation. Each request must fit all configured limits, with equality allowed. The ledger records actual usage once, including cached input at the configured input rate.

Anthropic's [token count](https://platform.claude.com/docs/en/build-with-claude/token-counting) has no guaranteed error margin. For priced input under any cap, both callers budget the configured model's full [`max_input_tokens`](https://platform.claude.com/docs/en/models/overview) plus the requested output maximum. They refuse a missing, invalid or inconsistent ceiling, including a model ID that resolves to a different ID. This adds a metadata lookup and can reject short prompts when the remaining balance is low.

A block records a refusal. A smaller request that fits can still proceed. The next check after Rome midnight clears only prior-day budget blocks. Read-only status excludes expired blocks immediately. Node's `Intl.DateTimeFormat` supplies the Europe/Rome calendar, including daylight saving transitions.

The service checks the resolved sandbox provider after triage. Managed Agents cannot bound or reconcile its remote model loop through the proxy. With any configured limit, the service blocks the run before startup and notifies the thread. Uncapped deployments retain the managed route.

## Alternatives Considered

A caller-supplied token count could understate the prompt cost. A fixed UTC offset would move the daily reset by one hour for part of the year.

## Consequences

Set tariffs before sending model requests. Prices require whole micro-dollars per token. The check and block update share one transaction. A proxy lease serializes budget checks and generation through reconciliation. Coordinator clients in the service process serialize the same steps by Slack thread job ID. A request that times out while waiting skips the check and generation. Separate jobs can spend against the same available daily balance. Reservations and tariff versioning remain deferred.

## Adoption Impact

[Architecture](../tech/architecture.md#sandbox-providers) describes the budget contract on the model path.
