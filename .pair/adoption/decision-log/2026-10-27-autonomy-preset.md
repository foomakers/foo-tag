# Decision: Autonomy preset — escalate-red

## Date

2026-10-27

## Status

Active (amended 2026-10-28 — merge gate `hold-when; has: needs-review`)

## Category

Process Decision

## Context

Bootstrap Step 4.2c. Single developer, review enforcement disabled, yellow reviewers overridden to 0: the pair review is the reviewer below red, and red must reach the developer.

## Decision

`preset: escalate-red` under `## Autonomy`, with the explicit key `merge: hold-when; has: needs-review`. Unattended runs implement every card up to the review-approved PR; green and yellow cards merge alone; a red card parks `awaiting-human` at the merge stage because `pair-explicit-approval` still requires a human approval at red. Only a card carrying `needs-review` escalates before implementation.

Amendment (2026-10-28): the preset's own merge gate (`hold-when; has: risk:red`) is evaluated before every stage dispatch of an `until: merged` run, so red cards escalated before being implemented. The owner wants autonomous development up to the merge, with escalation only at merge.

## Alternatives Considered

- **full**: red cards (execution, integrity, connectors) would merge unattended.
- **supervised**: every step waits for a human; too slow for one developer.
- **`merge: hold-always`**: implements everything but parks green and yellow too.
- **`merge: hold-never`**: would waive `pair-explicit-approval` on red PRs.

## Consequences

Together with the criticality table, changes to the security-critical packages escalate; everything else can auto-merge after gates and the pair review.

## Adoption Impact

- `adoption/tech/automation.md`: `## Autonomy` (created from the automation template).
