# Decision: Autonomy preset — escalate-red

## Date

2026-10-27

## Status

Active

## Category

Process Decision

## Context

Bootstrap Step 4.2c. Single developer, review enforcement disabled, yellow reviewers overridden to 0: the pair review is the reviewer below red, and red must reach the developer.

## Decision

`preset: escalate-red` under `## Autonomy`: unattended runs prepare and merge alone; a `risk:red` card waits for the developer.

## Alternatives Considered

- **full**: red cards (execution, integrity, connectors) would merge unattended.
- **supervised**: every step waits for a human; too slow for one developer.

## Consequences

Together with the criticality table, changes to the security-critical packages escalate; everything else can auto-merge after gates and the pair review.

## Adoption Impact

- `adoption/tech/automation.md`: `## Autonomy` (created from the automation template).
