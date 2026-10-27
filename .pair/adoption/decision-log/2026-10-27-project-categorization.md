# Decision: Project categorization — Type A (Pet/PoC)

## Date

2026-10-27

## Status

Active

## Category

Process Decision

## Context

Bootstrap Phase 1 requires a project type before technical decisions. Key constraints from the PRD: one developer with a coding agent, fixed 6-week POC (5 weeks development, 1 week pilot), one Linux host, N channel→repository bindings with 1-2 in the pilot, up to 4 concurrent sandboxes, internal allowlisted users only, no external compliance; strict security requirements (fail-closed sandbox, no secrets in the sandbox, recorded writes).

## Decision

LearnnTag is categorized as **Type A (Pet/PoC)**. Evidence: team of one, minimal budget and fixed short timebox, small internal user group, no compliance, fast iteration with weekly gates. The strict security requirements are carried by the PRD and by dedicated ADRs; they do not change the project type.

## Alternatives Considered

- **Type B (Startup/Scale-up)**: not chosen — team size (1) and scale (one host, internal pilot) do not match; the v2 decision after the pilot may revisit it.
- **Type C (Enterprise)**: not chosen — no compliance requirements, no large team.

## Consequences

Where the repository and the PRD are silent, the bootstrap checklist's Type A per-project-type defaults are the fallback for the following decisions; every such value is still confirmed in guided mode.

## Adoption Impact

None directly: the categorization is read from this decision log by `/pair-process-bootstrap` (Phase 1) and by the `assess-*` skills when they weigh criteria by project type.
