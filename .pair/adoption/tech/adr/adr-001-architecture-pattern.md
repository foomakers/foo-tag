# ADR: Modular monolith with one package per bounded context

## Status

Accepted

## Date

2026-10-27

## Context

- LearnnTag POC: one developer, 6-week timebox, Type A ([categorization](../../decision-log/2026-10-27-project-categorization.md)); one Linux host; N Slack channels bound to N repositories.
- Logic must be shared by more than one frontend: Slack today, the admin CLI, possibly others later.
- Many external integrations (Slack, Linear, GitHub, model provider, storage, sandbox) and fault-injection tests are required by the PRD.
- Reference: the pair monorepo separates frontends (`apps/`) from shared logic (`packages/`) and binds each package to a bounded context (pair ADR-014).

## Options Considered

### Option 1: Modular monolith, one package per bounded context

- **Description**: One service and deployable; logic in workspace packages, one per bounded context, organized internally in folders; frontends in `apps/`.
- **Pros**: Simplest operation for one developer; logic reused by every frontend; package boundaries mean something (a context), avoiding fragmentation.
- **Cons**: Module isolation is enforced by package rules and review, not by processes.

### Option 2: Modular monolith with hexagonal architecture (mandatory ports and adapters)

- **Description**: Same deployable, plus explicit ports for every external dependency.
- **Pros**: Maximum testability and replaceability.
- **Cons**: Extra interfaces everywhere; ceremony not justified for the POC. Rejected by the owner: wrap only where needed.

### Option 3: Microservices

- **Description**: Hub, runner and proxies as separate services.
- **Pros**: Ready for remote runners.
- **Cons**: Network auth, deployment and fencing out of reach for one developer in 6 weeks.

## Decision

Option 1. The package list is derived from the bounded-context mapping (bootstrap Phase 3.5) rather than chosen up front; the current scaffold packages are provisional until then.

## Consequences

### Benefits

- One deployable, one database, transactions across modules.
- New frontends reuse packages unchanged; v2 can move a context out of process without rewriting its logic.

### Trade-offs and Limitations

- No mandatory ports: where a test needs a fake (Slack, pi, provider, connectors) or the PRD needs a boundary (credential proxy), the dependency is wrapped explicitly.
- The scaffold packages created before this decision must be reshaped after Phase 3.5.

## Adoption Impact

- `adoption/tech/architecture.md`: core pattern, frontends, module rules, package-per-bounded-context rule.
