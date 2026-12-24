# Decision: Check model spend in the service

## Date

2026-11-02, updated 2026-12-12 after #26, updated 2026-12-24 after #151

## Status

Active

## Category

Design

## Context

#36 limits model spend per run, job and Rome calendar day. [ADR-005](../tech/adr/adr-005-pi-model-transport.md) supplies the executor proxy, and the coordinator makes its own model requests.

## Decision

Session owns the SQLite tables `budget_tariffs`, `budget_limits`, `budget_ledger`, `budget_provider_caps`, `budget_provider_months`, `budget_cap_alerts` and `blocks`. The execution proxy receives a budget contract so the packages stay acyclic. The service counts prompt tokens with the provider and checks the requested maximum output before generation. The proxy uses its lease's run and job IDs. For coordinator calls the Slack event identifies the run and its thread identifies the job.

Operators set integer micro-dollar prices for each input and output token. One dollar equals 1,000,000 micro-dollars. An unset limit imposes no cap. A missing tariff prevents generation. Each request must fit all configured limits, with equality allowed. The ledger records actual usage once, including cached input at the configured input rate.

Anthropic's [token count](https://platform.claude.com/docs/en/build-with-claude/token-counting) has no guaranteed error margin. For priced input under any cap, both callers budget the configured model's full [`max_input_tokens`](https://platform.claude.com/docs/en/models/overview) plus the requested output maximum. They refuse a missing, invalid or inconsistent ceiling, including a model ID that resolves to a different ID. This adds a metadata lookup and can reject short prompts when the remaining balance is low.

A block records a refusal. A smaller request that fits can still proceed. The next check after Rome midnight clears only prior-day budget blocks. Read-only status excludes expired blocks immediately. Node's `Intl.DateTimeFormat` supplies the Europe/Rome calendar, including daylight saving transitions.

The service checks the resolved sandbox provider after triage. Managed Agents cannot bound or reconcile its remote model loop through the proxy. With any configured limit, or a monthly cap on Anthropic, the service blocks the run before startup and notifies the thread. Uncapped deployments retain the managed route.

### Monthly cap per provider (#151)

A provider can have a monthly cap in integer micro-dollars. An unset cap changes nothing. The month is the Europe/Rome calendar month. Spend is the ledger cost of every coordinator and proxy request to that provider's models, keyed `<YYYY-MM>:<provider>` and written with the run, job and day rows. Callers pass the provider with the model. A request without a provider is refused, like a missing tariff.

The cap is one more limit in the same check: month spend plus worst case must fit, equality allowed. An exceeded cap binds before any run, job or day limit; among those the tightest binds. The refusal names the provider and the reset date. No other provider takes over. A month block survives the daily sweep and clears when the Rome month changes.

At 80% of the cap the service stores one alert per provider and month and logs `budget.cap_alert`. It evaluates the alert after recording usage and on each check, so a cap lowered below the spend also alerts. A failed alert write never fails the request. The dashboard (#160) reads the stored alerts. Operators set caps with `agent budget set-cap` and `unset-cap`.

## Alternatives Considered

A caller-supplied token count could understate the prompt cost. A fixed UTC offset would move the daily reset by one hour for part of the year. A `month` scope in `budget_ledger` would need a SQLite table rebuild because of its scope constraint, so provider months have their own table.

## Consequences

Set tariffs before sending model requests. Prices require whole micro-dollars per token. The check and block update share one transaction. A proxy lease serializes budget checks and generation through reconciliation. Coordinator clients in the service process serialize the same steps by Slack thread job ID. A request that times out while waiting skips the check and generation. Separate jobs can spend against the same available daily or monthly balance. Spend recorded before #151 has no provider and does not count toward a month. Reservations and tariff versioning remain deferred.

## Adoption Impact

[Architecture](../tech/architecture.md#sandbox-providers) describes the budget contract on the model path.
