# Decision: Release, deploy and continuous delivery strategy (POC)

## Date

2026-10-28

## Status

Active

## Category

Infrastructure / Delivery

## Context

The release/deploy/CD approach was undecided at the ADR level (ADR-002 stated only "Deploy: manual"). Story #51 settles it for the POC along five dimensions (target, artifact, versioning, trigger, rollback), confirming the POC-consistent answers already backed by existing decisions (ADR-002, ADR-003, ADR-004, decision-log/2026-10-27-tech-stack-initial).

## Decision

Manual delivery from `main` to the local macOS host for the POC:

- **Target**: local macOS host only, no staging; what runs on it depends on `sandbox.provider` (ADR-004) — `managed-agents` or `docker-pi`.
- **Artifact**: host build of the source checkout; the service runs as a Node process (ADR-003), no GHCR image. No secret is baked into the artifact (env file git-ignored, host-local).
- **Versioning**: annotated git tags + generated release notes; no changesets.
- **Trigger**: manual `pnpm deploy` from `main`; self-hosted-runner CD deferred to the VPC move.
- **Rollback**: `pnpm deploy:rollback` redeploys the previous tag with the same fail-closed guards.

Deploy is fail-closed: it refuses a dirty tree, a non-tagged commit, or a missing provider prerequisite (env file; Docker for `docker-pi`; the credential-proxy tunnel for `managed-agents`).

Implemented in `tools/delivery` (`@learnn/delivery`), wired as root `pnpm release` / `pnpm deploy` / `pnpm deploy:rollback`, documented in `docs/runbook-deploy.md`.

## Alternatives Considered

- **Self-hosted runner CD on the Mac**: deferred to the VPC move (ADR-002 keeps deploy manual for the POC).
- **Docker image on GHCR as the artifact**: rejected for the POC — the service is a host Node process (ADR-003, infrastructure.md § Execution and Isolation).
- **Changesets for versioning**: rejected while deploy is manual from `main` (decision-log/2026-10-27-tech-stack-initial); tags-only.

## Consequences

Single-host availability remains an accepted POC trade-off (ADR-002). The delivery path moves to the VPC later: self-hosted runner, cloud object storage, and a possible service image are follow-up decisions.

## Adoption Impact

- `adoption/tech/adr/adr-002-infrastructure-strategy.md`: revised with the § Release, deploy and continuous delivery section.
- `adoption/tech/tech-stack.md`: Release section updated.
- `adoption/tech/infrastructure.md`: CI/CD links the runbook.
