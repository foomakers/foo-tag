# Decision: Budget Control — session-owned ledger, contract-only model proxy, Intl for Europe/Rome

## Date

2026-11-02

## Status

Active

## Category

Design

## Context

US-36: bound model spend per run/job/day, enforced before every model request.
`packages/model-proxy` did not exist; no `blocks` table existed.

## Decision

- `packages/session/src/budget` owns tables `budget_tariffs`, `budget_limits`, `budget_ledger`, `blocks` (additive, idempotent DDL).
- All amounts integer micro-dollars; tariffs are integer micro-dollars **per token**; non-integer/negative input is rejected, unknown tariff fails closed.
- An unset limit does not bind (limits are operator-configured; no defaults ship).
- Europe/Rome day via `Intl.DateTimeFormat` (platform tz database): no new dependency, DST-safe.
- A `budget` block is cleared lazily (every `check`) when its Rome day is past; only `type='budget'` rows are touched.
- New `packages/model-proxy` depends on a structural `BudgetContract`, never on session; session's `Budget` satisfies it (proved by a test).
- Live wiring of `onBlock` / `status` budget provider into `apps/service` waits for the thread-aware run path (not in this story's reachable surface).
