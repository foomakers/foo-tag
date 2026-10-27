# Decision: Quality gate setup — standard pipeline

## Date

2026-10-27

## Status

Active

## Category

Process Decision

## Context

Bootstrap Phase 3.2. The installed way-of-working carried pair's defaults (standard pipeline, Formatting row, review enforcement disabled); the owner was asked about custom gates and the review gate.

## Decision

Standard pipeline only: `pnpm quality-gate` = `turbo run ts:check test lint && pnpm format:check` (check-only formatting). No custom gates. Review enforcement `disabled`: the pair review runs and reports but does not block merges.

## Alternatives Considered

- **Custom gates (dependency audit, sandbox isolation tests as a gate)**: not now; secret scanning arrives through `/pair-capability-setup-gates`.
- **Review enforcement enabled**: a single maintainer could not obtain the non-author approval required for red PRs.

## Consequences

Gate scripts exist at the workspace root and per package. Hooks and CI are provisioned by `/pair-capability-setup-gates`.

## Adoption Impact

- `adoption/tech/way-of-working.md`: Quality Gates (command, review enforcement).
