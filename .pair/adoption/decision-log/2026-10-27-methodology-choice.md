# Decision: Kanban adopted for development workflow

## Date

2026-10-27

## Status

Active

## Category

Process Decision

## Context

Bootstrap methodology assessment. One developer working with coding agents; fixed 6-week POC with weekly gates A–D. The KB comparison matrix scored Scrum 6.89, Kanban 6.89, Lean 6.85 (within 10%), so the top two were presented.

## Decision

Kanban: continuous flow, no ceremonies and no weekly review; canonical board columns (Draft, Ready, In Progress, Review, Done); WIP limit of 2 stories In Progress; the PRD's weekly gates are the only checkpoints, with the reduce-or-move-to-v2 rule applied within one day.

## Alternatives Considered

- **Scrum with 1-week sprints**: sprints would match the gates, but ceremonies for a team of one add cost without value.
- **Kanban with a weekly review**: proposed, not chosen — the gates already provide the checkpoint.
- **WIP limit 1**: proposed, not chosen — 2 allows parallel work with agents.

## Consequences

Process profile stays `default`. Board setup follows in `/pair-capability-setup-pm`.

## Adoption Impact

- `adoption/tech/way-of-working.md`: Methodology section.
