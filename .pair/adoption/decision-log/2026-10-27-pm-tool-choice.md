# Decision: GitHub Projects adopted for project management with Kanban workflow

## Date

2026-10-27

## Status

Active

## Category

Tooling Preference

## Context

The repository `learnn-com/learnn-tag` needs a tracker for its own development. The product connects to the issue tracker each repository declares (Linear or GitHub); that is a product concern, not this repository's backlog. The owner asked for the simplest setup: tasks inside user stories, no default assignee, and optionally issues only.

## Decision

GitHub Projects with Kanban: project "LearnnTag" (`learnn-com` #3) linked to the repository, a single `Status` field with the canonical macrostates, item types and priorities as labels, tasks as checklists inside user stories, no default assignee (assign when a card moves to In Progress). Access through the `gh` CLI.

## Alternatives Considered

- **Issues only, no Project**: supported by the GitHub adapter (board writes no-op, Draft/Ready from the Definition of Ready), but `In Progress`/`Review` would not be readable and the WIP limit would not be checkable; a one-field board keeps the pair skills working at almost no cost.
- **Task issues**: rejected, tasks stay in the story body.
- **Default assignee**: rejected by the owner.
- **Linear**: not chosen for this repository.

## Consequences

Skills file items unassigned and warn. Two board workflows must be enabled manually in the project settings.

## Adoption Impact

- `adoption/tech/way-of-working.md`: Project Management and Assignment sections.
