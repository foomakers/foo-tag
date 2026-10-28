# Decision: Commits and PR titles reference issues as `#<number>`

## Date

2026-10-28

## Status

Active

## Category

Convention Adoption

## Context

The KB commit template prefixes commits with `[US-###]`, which GitHub does not link to the issue. The owner wants commits and texts to reference issues so GitHub links them automatically.

## Decision

Project template overrides in `.pair/adoption/tech/templates/` (resolved override-first by the skills):

- `commit-template.md`: story code `[#<issue>]` (e.g. `[#123] feat: …`); bugs use `[#<issue>]` with type `fix` and `Closes #<issue>`; tasks are checklist items inside the story, referenced as `T-<n>` (e.g. `Refs: #123 (T-1)`).
- `pr-template.md`: PR title `[#<issue>] <type>: <description>`; body carries `Closes #<story issue>` (a bare mention does not link the PR to the card).

Branch names keep the pair default `feature/US-<id>-<slug>`: the delivery-cycle script derives it (`cycle-dispatch.mjs`) and a branch name does not affect GitHub linking.

## Alternatives Considered

- **Keep `[US-###]`**: commits are not linked to issues on GitHub.
- **Override the branch template too**: rejected — the automated cycle derives branch names itself, so the template would disagree with the real branches.

## Consequences

Commits produced from now on carry `#<issue>`; commits already made with `[US-###]` stay as they are.

## Adoption Impact

- `.pair/adoption/tech/templates/commit-template.md`, `.pair/adoption/tech/templates/pr-template.md` (new overrides).
- `adoption/tech/way-of-working.md`: Project Management note.
